import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import { finalizeEvent } from 'nostr-tools/pure'
import { Relay } from 'nostr-tools/relay'
import WebSocket, { type RawData, WebSocketServer } from 'ws'

import { NostrRelayClient } from '@/adapters/nostr-relay.js'

const TEST_PRIVATE_KEY = new Uint8Array(32).fill(2)

describe('NostrRelayClient real WebSocket integration', () => {
  it('一時test relayへの切断後にoverlap再購読し、eventをdedupeする', async () => {
    const testRelay = new LocalNip01TestRelay()
    const relayUrl = await testRelay.start()
    let now = 1_000_000
    const relay = new NostrRelayClient(relayUrl, {
      reconnectBackoffMs: [1],
      reconnectOverlapSeconds: 5,
      recoveryWindowSeconds: 60,
      random: () => 0,
      now: () => now,
    })
    const receivedEventIds: string[] = []
    let eoseCount = 0

    try {
      await relay.connect()
      relay.subscribe([{ kinds: [1], since: 900 }], {
        onEvent: async (event) => {
          receivedEventIds.push(event.id)
        },
        onEndOfStoredEvents: async () => {
          eoseCount += 1
        },
      })

      await waitFor(() => testRelay.requests.length === 1, '最初のREQを受信できませんでした')
      await waitFor(() => eoseCount === 1, '最初のEOSEを処理できませんでした')
      assert.deepEqual(testRelay.requests[0]?.filters, [{ kinds: [1], since: 900 }])

      const firstEvent = createSignedEvent('first', 999)
      testRelay.sendEvent(0, firstEvent)
      await waitFor(() => receivedEventIds.length === 1, '最初のeventを受信できませんでした')

      now = 1_001_000
      testRelay.terminateConnections()
      await waitFor(() => testRelay.requests.length === 2, '再接続後のREQを受信できませんでした')
      await waitFor(() => eoseCount === 2, '再接続後のEOSEを処理できませんでした')

      assert.notEqual(testRelay.requests[0]?.connectionId, testRelay.requests[1]?.connectionId)
      assert.deepEqual(testRelay.requests[1]?.filters, [{ kinds: [1], since: 994 }])

      const secondEvent = createSignedEvent('second', 999)
      testRelay.sendEvent(1, firstEvent)
      testRelay.sendEvent(1, secondEvent)
      await waitFor(() => receivedEventIds.length === 2, '再接続後のeventを受信できませんでした')

      assert.deepEqual(receivedEventIds, [firstEvent.id, secondEvent.id])
      assert.equal(testRelay.connectionCount, 2)
      testRelay.assertNoProtocolErrors()
    } finally {
      relay.close()
      await testRelay.stop()
    }
  })

  it('ACK前の切断後に同じevent IDを再送する', async () => {
    const testRelay = new LocalNip01TestRelay()
    testRelay.onPublishedEvent = (socket, event, index) => {
      if (index === 0) {
        socket.terminate()
        return
      }
      socket.send(JSON.stringify(['OK', event.id, false, 'duplicate: already have']))
    }
    const relayUrl = await testRelay.start()
    const relay = new NostrRelayClient(relayUrl, {
      transportFactory: (url) => {
        const transport = new Relay(url, {
          enablePing: true,
          enableReconnect: false,
        })
        transport.publishTimeout = 50
        return transport
      },
      reconnectBackoffMs: [1],
      publishTtlMs: 5_000,
      publishRetryDelayMs: 0,
      random: () => 0,
    })

    try {
      await relay.connect()
      const event = createSignedEvent('publish retry', 1_000)
      const reason = await relay.publish(event)

      assert.match(reason, /^duplicate:/)
      assert.deepEqual(
        testRelay.publishedEvents.map((publishedEvent) => publishedEvent.id),
        [event.id, event.id]
      )
      assert.equal(testRelay.connectionCount, 2)
      testRelay.assertNoProtocolErrors()
    } finally {
      relay.close()
      await testRelay.stop()
    }
  })

  it('test relay停止後のbackoff中にshutdownできる', async () => {
    const testRelay = new LocalNip01TestRelay()
    const relayUrl = await testRelay.start()
    const relay = new NostrRelayClient(relayUrl, {
      reconnectBackoffMs: [10_000],
      random: () => 1,
    })

    try {
      await relay.connect()
      await testRelay.stop()
      await waitFor(
        () => relay.getStatus().state === 'backoff',
        'test relay停止後にbackoffへ遷移しませんでした'
      )

      relay.close()
      await delay(20)

      assert.equal(relay.getStatus().state, 'closed')
      assert.equal(relay.getStatus().reconnectAttempts, 1)
      testRelay.assertNoProtocolErrors()
    } finally {
      relay.close()
      await testRelay.stop()
    }
  })
})

interface RelayRequest {
  connectionId: number
  subscriptionId: string
  filters: Filter[]
  socket: WebSocket
}

type PublishedEventHandler = (socket: WebSocket, event: Event, index: number) => void

class LocalNip01TestRelay {
  readonly requests: RelayRequest[] = []
  readonly publishedEvents: Event[] = []
  readonly protocolErrors: unknown[] = []
  onPublishedEvent?: PublishedEventHandler
  connectionCount = 0
  private readonly connections = new Set<WebSocket>()
  private server?: WebSocketServer

  async start(): Promise<string> {
    if (this.server !== undefined) {
      throw new Error('test relayは既に起動しています')
    }

    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    this.server = server
    server.on('connection', (socket) => {
      this.connectionCount += 1
      const connectionId = this.connectionCount
      this.connections.add(socket)
      socket.on('close', () => {
        this.connections.delete(socket)
      })
      socket.on('error', () => undefined)
      socket.on('message', (data) => {
        this.handleMessage(socket, connectionId, data)
      })
    })

    await new Promise<void>((resolve, reject) => {
      const handleListening = () => {
        server.off('error', handleError)
        resolve()
      }
      const handleError = (error: Error) => {
        server.off('listening', handleListening)
        reject(error)
      }
      server.once('listening', handleListening)
      server.once('error', handleError)
    })
    server.on('error', (error) => {
      this.protocolErrors.push(error)
    })

    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('test relayのloopback addressを取得できませんでした')
    }
    const networkAddress = address as AddressInfo
    if (networkAddress.address !== '127.0.0.1') {
      await this.stop()
      throw new Error(`test relayがloopback以外へbindされました: ${networkAddress.address}`)
    }

    return `ws://127.0.0.1:${networkAddress.port}`
  }

  async stop(): Promise<void> {
    const server = this.server
    if (server === undefined) {
      return
    }
    this.server = undefined
    for (const socket of this.connections) {
      socket.terminate()
    }
    this.connections.clear()

    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) {
          resolve()
        } else {
          reject(error)
        }
      })
    })
  }

  terminateConnections(): void {
    for (const socket of this.connections) {
      socket.terminate()
    }
  }

  sendEvent(requestIndex: number, event: Event): void {
    const request = this.requests[requestIndex]
    if (request === undefined) {
      throw new Error(`REQ ${requestIndex} が存在しません`)
    }
    if (request.socket.readyState !== WebSocket.OPEN) {
      throw new Error(`REQ ${requestIndex} のsocketが開いていません`)
    }
    request.socket.send(JSON.stringify(['EVENT', request.subscriptionId, event]))
  }

  assertNoProtocolErrors(): void {
    assert.deepEqual(this.protocolErrors, [])
  }

  private handleMessage(socket: WebSocket, connectionId: number, data: RawData): void {
    try {
      const message: unknown = JSON.parse(data.toString())
      if (!Array.isArray(message) || typeof message[0] !== 'string') {
        throw new Error('test relayが不正なmessageを受信しました')
      }

      if (message[0] === 'REQ') {
        const subscriptionId = message[1]
        if (typeof subscriptionId !== 'string') {
          throw new Error('REQにsubscription IDがありません')
        }
        const filters = message.slice(2) as Filter[]
        this.requests.push({ connectionId, subscriptionId, filters, socket })
        socket.send(JSON.stringify(['EOSE', subscriptionId]))
        return
      }

      if (message[0] === 'EVENT') {
        const event = message[1] as Event
        this.publishedEvents.push(event)
        const index = this.publishedEvents.length - 1
        if (this.onPublishedEvent === undefined) {
          socket.send(JSON.stringify(['OK', event.id, true, 'saved']))
        } else {
          this.onPublishedEvent(socket, event, index)
        }
      }
    } catch (error) {
      this.protocolErrors.push(error)
    }
  }
}

function createSignedEvent(content: string, createdAt: number): Event {
  return finalizeEvent(
    {
      kind: 1,
      content,
      tags: [],
      created_at: createdAt,
    },
    TEST_PRIVATE_KEY
  )
}

async function waitFor(
  condition: () => boolean,
  failureMessage: string,
  timeoutMs = 5_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) {
      return
    }
    await delay(5)
  }
  throw new Error(failureMessage)
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds))
}
