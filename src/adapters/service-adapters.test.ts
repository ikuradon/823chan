import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { MeilisearchNoteSearch } from '@/adapters/meilisearch.js'
import { NostrPublisher } from '@/adapters/nostr-publisher.js'
import { NostrRelayClient, type RelayTransport } from '@/adapters/nostr-relay.js'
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
      connect: async () => {
        calls.push('connect')
      },
      publish: async () => 'ok',
      subscribe: (_filters, handlers) => {
        onevent = handlers.onevent
        oneose = handlers.oneose
      },
      close: () => {
        calls.push('close')
      },
    }
    const relay = new NostrRelayClient('wss://example.com', transport)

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
})
