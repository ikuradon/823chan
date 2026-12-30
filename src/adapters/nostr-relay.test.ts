import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import {
  NostrRelayClient,
  type RelayTransport,
  type RelayTransportSubscription,
} from '@/adapters/nostr-relay.js'
import { RelayPublishError, type RelayPublishErrorCode } from '@/ports/relay-client.js'

const event: Event = {
  id: 'event-id',
  pubkey: 'pubkey',
  kind: 1,
  content: 'content',
  tags: [],
  created_at: 1,
  sig: 'signature',
}

describe('NostrRelayClient', () => {
  it('callback名をportへ変換する', async () => {
    let onevent: ((event: Event) => void) | undefined
    let oneose: (() => void) | undefined
    const calls: string[] = []
    const transport: RelayTransport = {
      connected: false,
      onclose: null,
      connect: async () => {
        transport.connected = true
        calls.push('connect')
      },
      publish: async () => 'ok',
      subscribe: (_filters, handlers) => {
        onevent = handlers.onevent
        oneose = handlers.oneose
        return { close: () => undefined }
      },
      close: () => {
        transport.connected = false
        calls.push('close')
      },
    }
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => transport,
    })

    await relay.connect()
    relay.subscribe([{}], {
      onEvent: async (received) => {
        calls.push(received.id)
      },
      onEndOfStoredEvents: async () => {
        calls.push('eose')
      },
    })
    onevent?.(event)
    oneose?.()
    await Promise.resolve()
    relay.close()

    assert.deepEqual(calls, ['connect', 'event-id', 'eose', 'close'])
  })

  it('初回接続失敗からbackoff後に復旧する', async () => {
    const transports = [
      new FakeRelayTransport(async () => {
        throw new Error('temporary failure')
      }),
      new FakeRelayTransport(),
    ]
    let created = 0
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => {
        const transport = transports[created]
        assert.ok(transport)
        created += 1
        return transport
      },
      reconnectBackoffMs: [1],
      random: () => 0,
    })

    await relay.connect()

    assert.equal(created, 2)
    assert.equal(relay.getStatus().state, 'connected')
    assert.equal(relay.getStatus().reconnectAttempts, 0)
    relay.close()
  })

  it('overlap再購読し、event IDをdedupeする', async () => {
    let now = 1_000_000
    const transports: FakeRelayTransport[] = []
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => {
        const transport = new FakeRelayTransport()
        transports.push(transport)
        return transport
      },
      reconnectBackoffMs: [1],
      reconnectOverlapSeconds: 5,
      recoveryWindowSeconds: 60,
      random: () => 0,
      now: () => now,
    })
    const received: string[] = []

    await relay.connect()
    relay.subscribe([{ kinds: [1], since: 900 }], {
      onEvent: async (receivedEvent) => {
        received.push(receivedEvent.id)
      },
    })
    transports[0]?.emitEvent({
      ...event,
      id: 'same-second',
      created_at: 999,
    })
    await flushPromises()

    now = 1_001_000
    transports[0]?.disconnect()
    await waitFor(() => transports.length === 2 && relay.getStatus().state === 'connected')

    assert.deepEqual(transports[1]?.subscriptions[0]?.filters, [{ kinds: [1], since: 994 }])
    transports[1]?.emitEvent({
      ...event,
      id: 'same-second',
      created_at: 999,
    })
    transports[1]?.emitEvent({
      ...event,
      id: 'new-same-second',
      created_at: 999,
    })
    await flushPromises()

    assert.deepEqual(received, ['same-second', 'new-same-second'])
    relay.close()
  })

  it('旧transportの遅延errorを隔離して現connectionからpublishする', async () => {
    let rejectFirstPublish: ((error: Error) => void) | undefined
    const first = new FakeRelayTransport()
    first.publishImplementation = async () =>
      new Promise<string>((_resolve, reject) => {
        rejectFirstPublish = reject
      })
    const second = new FakeRelayTransport()
    const transports = [first, second]
    let created = 0
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => {
        const transport = transports[created]
        assert.ok(transport)
        created += 1
        return transport
      },
      reconnectBackoffMs: [1],
      random: () => 0,
    })

    await relay.connect()
    const published = relay.publish(event)
    await waitFor(() => rejectFirstPublish !== undefined)
    first.disconnect()
    await waitFor(() => created === 2 && relay.getStatus().state === 'connected')
    rejectFirstPublish?.(new Error('connection closed'))

    assert.equal(await published, 'ok')
    assert.equal(created, 2)
    assert.equal(relay.getStatus().state, 'connected')
    assert.deepEqual(
      second.publishedEvents.map((publishedEvent) => publishedEvent.id),
      ['event-id']
    )
    relay.close()
  })

  it('publish queue上限とcloseをcallerへ伝える', async () => {
    const relay = new NostrRelayClient('wss://example.com', {
      publishQueueLimit: 1,
    })
    const queued = relay.publish(event)

    const queueFullError = await expectPublishError(
      relay.publish({ ...event, id: 'second' }),
      'queue-full',
      true
    )
    assert.match(queueFullError.message, /queueが上限/)

    relay.close()
    const closedError = await expectPublishError(queued, 'client-closed', false)
    assert.match(closedError.message, /リレー接続を終了/)
    await expectPublishError(relay.publish({ ...event, id: 'after-close' }), 'client-closed', false)
    assert.equal(relay.getStatus().publishQueueSize, 0)
  })

  it('OSの一時的なnetwork error codeでconnectionをrecycleしてretryする', async () => {
    for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT']) {
      const first = new FakeRelayTransport()
      first.publishImplementation = async () => {
        throw Object.assign(new Error('write failed'), { code })
      }
      const second = new FakeRelayTransport()
      const transports = [first, second]
      let created = 0
      const relay = new NostrRelayClient('wss://example.com', {
        transportFactory: () => {
          const transport = transports[created]
          assert.ok(transport)
          created += 1
          return transport
        },
        reconnectBackoffMs: [1],
        random: () => 0,
      })

      await relay.connect()
      assert.equal(await relay.publish(event), 'ok')
      assert.equal(created, 2)
      assert.equal(first.connected, false)
      assert.deepEqual(
        second.publishedEvents.map((publishedEvent) => publishedEvent.id),
        ['event-id']
      )
      relay.close()
    }
  })

  it('1つのeventに応答がなくても、接続を保ったままほかのeventを送る', async () => {
    const transports: FakeRelayTransport[] = []
    const relay = new NostrRelayClient('wss://relay.example', {
      transportFactory: () => {
        const transport = new FakeRelayTransport()
        transport.publishImplementation = async ({ id }) => {
          if (id === 'silent') throw new Error('publish timed out')
          return 'ok'
        }
        transports.push(transport)
        return transport
      },
      reconnectBackoffMs: [1],
      random: () => 0.5,
    })
    await relay.connect()

    // 優先のeventでも、応答がなければ後ろへ回す
    const silent = expectPublishError(
      relay.publish({ ...event, id: 'silent' }, { priority: true }),
      'queue-expired',
      true
    )
    const others = ['a', 'b'].map((id) => relay.publish({ ...event, id }))
    assert.deepEqual(await Promise.all(others), ['ok', 'ok'])
    assert.equal(transports.length, 1)

    const error = await silent
    assert.equal((error.cause as Error).message, 'publish timed out')
    const attempts = transports.flatMap(({ publishedEvents }) =>
      publishedEvents.map(({ id }) => id)
    )
    assert.deepEqual(attempts, ['silent', 'a', 'b', 'silent', 'silent'])
    assert.equal(await relay.publish({ ...event, id: 'next' }), 'ok')
    assert.equal(transports.length, 1)
    relay.close()
  })

  it('続けて応答がなければ、つなぎ直してから送る', async () => {
    const transports: FakeRelayTransport[] = []
    const relay = new NostrRelayClient('wss://relay.example', {
      transportFactory: () => {
        const transport = new FakeRelayTransport()
        if (transports.length === 0) {
          transport.publishImplementation = async () => {
            throw new Error('publish timed out')
          }
        }
        transports.push(transport)
        return transport
      },
      reconnectBackoffMs: [1],
      random: () => 0.5,
    })
    await relay.connect()

    const published = ['a', 'b', 'c'].map((id) => relay.publish({ ...event, id }))
    assert.deepEqual(await Promise.all(published), ['ok', 'ok', 'ok'])
    assert.equal(transports.length, 2)
    assert.equal(transports[0]?.publishedEvents.length, 2)
    relay.close()
  })

  it('優先のeventは、待ちが上限でも受け付けて先に送る', async () => {
    const transport = new FakeRelayTransport()
    const relay = new NostrRelayClient('wss://relay.example', {
      transportFactory: () => transport,
      publishQueueLimit: 2,
    })
    const publish = (id: string, priority: boolean) => relay.publish({ ...event, id }, { priority })
    const accepted = [publish('a', false), publish('b', false)]
    await expectPublishError(publish('c', false), 'queue-full', true)
    accepted.push(publish('first', true), publish('second', true))
    await expectPublishError(publish('third', true), 'queue-full', true)

    await relay.connect()
    await Promise.all(accepted)
    assert.deepEqual(
      transport.publishedEvents.map(({ id }) => id),
      ['first', 'second', 'a', 'b']
    )
    relay.close()
  })

  it('明示的なpublish拒否をretryしない', async () => {
    const transport = new FakeRelayTransport()
    const rejection = new Error('blocked: policy')
    transport.publishImplementation = async () => {
      throw rejection
    }
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => transport,
    })

    await relay.connect()
    const error = await expectPublishError(relay.publish(event), 'relay-rejected', false)

    assert.match(error.message, /blocked: policy/)
    assert.equal(error.cause, rejection)
    assert.equal(transport.publishedEvents.length, 1)
    relay.close()
  })

  it('切断中publishをTTLで期限切れにする', async () => {
    const relay = new NostrRelayClient('wss://example.com', {
      publishTtlMs: 5,
    })

    const error = await expectPublishError(relay.publish(event), 'queue-expired', true)

    assert.match(error.message, /期限切れ/)
    assert.equal(relay.getStatus().publishQueueSize, 0)
    relay.close()
  })

  it('network retryの期限切れに最後のtransport errorを保持する', async () => {
    const transport = new FakeRelayTransport()
    const networkError = Object.assign(new Error('write failed'), {
      code: 'ECONNRESET',
    })
    transport.publishImplementation = async () => {
      throw networkError
    }
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => transport,
      reconnectBackoffMs: [100],
      publishTtlMs: 5,
      random: () => 1,
    })

    await relay.connect()
    const error = await expectPublishError(relay.publish(event), 'queue-expired', true)

    assert.equal(error.cause, networkError)
    relay.close()
  })

  it('closeがbackoffと接続待機を終了する', async () => {
    let created = 0
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => {
        created += 1
        return new FakeRelayTransport(async () => {
          throw new Error('offline')
        })
      },
      reconnectBackoffMs: [10_000],
      random: () => 1,
    })

    const connecting = relay.connect()
    await waitFor(() => relay.getStatus().state === 'backoff')
    relay.close()

    await assert.rejects(connecting, /終了/)
    await flushPromises()
    assert.equal(created, 1)
    assert.equal(relay.getStatus().state, 'closed')
  })
})

interface FakeTransportSubscription {
  filters: Filter[]
  handlers: {
    onevent(event: Event): void
    oneose?: () => void
  }
  handle: RelayTransportSubscription
}

class FakeRelayTransport implements RelayTransport {
  connected = false
  onclose: (() => void) | null = null
  readonly subscriptions: FakeTransportSubscription[] = []
  readonly publishedEvents: Event[] = []
  publishImplementation: (event: Event) => Promise<string> = async () => 'ok'

  constructor(
    private readonly connectImplementation: () => Promise<void> = async () => undefined
  ) {}

  async connect(): Promise<void> {
    await this.connectImplementation()
    this.connected = true
  }

  async publish(publishedEvent: Event): Promise<string> {
    this.publishedEvents.push(publishedEvent)
    return this.publishImplementation(publishedEvent)
  }

  subscribe(
    filters: Filter[],
    handlers: {
      onevent(event: Event): void
      oneose?: () => void
    }
  ): RelayTransportSubscription {
    const handle = {
      close: () => undefined,
    }
    this.subscriptions.push({ filters, handlers, handle })
    return handle
  }

  close(): void {
    this.connected = false
  }

  disconnect(): void {
    this.connected = false
    this.onclose?.()
  }

  emitEvent(emittedEvent: Event, subscriptionIndex = 0): void {
    this.subscriptions[subscriptionIndex]?.handlers.onevent(emittedEvent)
  }
}

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() >= deadline) {
      throw new Error('condition was not met')
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1))
  }
}

async function expectPublishError(
  promise: Promise<unknown>,
  code: RelayPublishErrorCode,
  retryable: boolean
): Promise<RelayPublishError> {
  let received: RelayPublishError | undefined
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof RelayPublishError)
    received = error
    return true
  })
  assert.ok(received)
  assert.equal(received.code, code)
  assert.equal(received.retryable, retryable)
  return received
}
