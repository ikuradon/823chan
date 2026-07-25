import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import { MeilisearchNoteSearch } from '@/adapters/meilisearch.js'
import { NostrPublisher } from '@/adapters/nostr-publisher.js'
import {
  NostrRelayClient,
  type RelayTransport,
  type RelayTransportSubscription,
} from '@/adapters/nostr-relay.js'
import { RedisKeyValueStore, type RedisClient } from '@/adapters/redis.js'
import { EventFactory } from '@/nostr/event-factory.js'

const event: Event = {
  id: 'event-id',
  pubkey: 'pubkey',
  kind: 1,
  content: 'content',
  tags: [],
  created_at: 1,
  sig: 'signature',
}

describe('service adapters', () => {
  it('Meilisearchのnote idだけを返す', async () => {
    const search = new MeilisearchNoteSearch('http://localhost', undefined, 'events', {
      search: async (query, options) => {
        assert.equal(query, '"keyword"')
        assert.deepEqual(options, { filter: ['kind = 1'], limit: 5 })
        return { hits: [{ id: 'first' }, { id: 42 }, { id: '' }] }
      },
    })
    assert.deepEqual(await search.search('keyword'), ['first'])
  })

  it('Redis key/valueとcloseをclientへ委譲する', async () => {
    const calls: string[] = []
    const client: RedisClient = {
      set: async (key, value) => {
        calls.push(`${key}:${value}`)
      },
      quit: async () => {
        calls.push('quit')
      },
    }
    const store = new RedisKeyValueStore('redis://localhost', () => client)

    await store.set('key', 1)
    await store.close()

    assert.deepEqual(calls, ['key:1', 'quit'])
  })

  it('NostrPublisherが生成eventをrelayへpublishする', async () => {
    const published: Event[] = []
    const publisher = new NostrPublisher(
      {
        publish: async (publishedEvent) => {
          published.push(publishedEvent)
          return 'ok'
        },
      },
      new EventFactory(new Uint8Array(32).fill(1), {
        now: () => new Date(1_000),
        unixTime: () => 1,
      }),
      { info: () => undefined, error: () => undefined }
    )

    await publisher.reply('reply', event)
    assert.equal(published[0]?.content, 'reply')
  })

  it('NostrPublisherがpublish errorをcallerへ伝える', async () => {
    const publisher = new NostrPublisher(
      {
        publish: async () => {
          throw new Error('publish failed')
        },
      },
      new EventFactory(new Uint8Array(32).fill(1), {
        now: () => new Date(1_000),
        unixTime: () => 1,
      }),
      { info: () => undefined, error: () => undefined }
    )

    await assert.rejects(publisher.post('post'), /publish failed/)
  })

  it('NostrRelayClientがcallback名をportへ変換する', async () => {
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

  it('NostrRelayClientが初回接続失敗からbackoff後に復旧する', async () => {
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

  it('NostrRelayClientがoverlap再購読し、event IDをdedupeする', async () => {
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
    transports[0]?.emitEvent({ ...event, id: 'same-second', created_at: 999 })
    await flushPromises()

    now = 1_001_000
    transports[0]?.disconnect()
    await waitFor(() => transports.length === 2 && relay.getStatus().state === 'connected')

    assert.deepEqual(transports[1]?.subscriptions[0]?.filters, [{ kinds: [1], since: 994 }])
    transports[1]?.emitEvent({ ...event, id: 'same-second', created_at: 999 })
    transports[1]?.emitEvent({ ...event, id: 'new-same-second', created_at: 999 })
    await flushPromises()

    assert.deepEqual(received, ['same-second', 'new-same-second'])
    relay.close()
  })

  it('NostrRelayClientが切断中の同一eventを再接続後にpublishする', async () => {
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
      publishRetryDelayMs: 0,
      random: () => 0,
    })

    await relay.connect()
    const published = relay.publish(event)
    await waitFor(() => rejectFirstPublish !== undefined)
    first.disconnect()
    rejectFirstPublish?.(new Error('connection closed'))

    assert.equal(await published, 'ok')
    assert.deepEqual(
      second.publishedEvents.map((publishedEvent) => publishedEvent.id),
      ['event-id']
    )
    relay.close()
  })

  it('NostrRelayClientがpublish queue上限とcloseをcallerへ伝える', async () => {
    const relay = new NostrRelayClient('wss://example.com', {
      publishQueueLimit: 1,
    })
    const queued = relay.publish(event)

    await assert.rejects(relay.publish({ ...event, id: 'second' }), /queueが上限/)
    relay.close()
    await assert.rejects(queued, /リレー接続を終了/)
    assert.equal(relay.getStatus().publishQueueSize, 0)
  })

  it('NostrRelayClientが明示的なpublish拒否をretryしない', async () => {
    const transport = new FakeRelayTransport()
    transport.publishImplementation = async () => {
      throw new Error('blocked: policy')
    }
    const relay = new NostrRelayClient('wss://example.com', {
      transportFactory: () => transport,
      publishRetryDelayMs: 0,
    })

    await relay.connect()
    await assert.rejects(relay.publish(event), /blocked: policy/)

    assert.equal(transport.publishedEvents.length, 1)
    relay.close()
  })

  it('NostrRelayClientが切断中publishをTTLで期限切れにする', async () => {
    const relay = new NostrRelayClient('wss://example.com', {
      publishTtlMs: 5,
    })

    await assert.rejects(relay.publish(event), /期限切れ/)
    assert.equal(relay.getStatus().publishQueueSize, 0)
    relay.close()
  })

  it('NostrRelayClientのcloseがbackoffと接続待機を終了する', async () => {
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
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) {
      return
    }
    await flushPromises()
  }
  throw new Error('condition was not met')
}
