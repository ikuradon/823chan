import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { NostrPublisher } from '@/adapters/nostr-publisher.js'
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
  it('Redis key/value、期限、closeをclientへ委譲する', async () => {
    const calls: string[] = []
    const errors: string[] = []
    const listeners = new Map<string, (error: Error) => void>()
    const client: RedisClient = {
      get: async (key) => `value of ${key}`,
      set: async (...arguments_: unknown[]) => {
        calls.push(arguments_.join(':'))
      },
      disconnect: () => calls.push('disconnect'),
      on: (name: string, listener: (error: Error) => void) => listeners.set(name, listener),
      del: async (...keys) => {
        calls.push(`del ${keys.join(' ')}`)
      },
      scan: async (cursor, ...options) => {
        calls.push(`scan ${cursor} ${options.join(' ')}`)
        return cursor === '0' ? ['7', ['a-1', 'a-2']] : ['0', ['a-2', 'a-3']]
      },
      quit: async () => {
        calls.push('quit')
      },
    }
    const store = new RedisKeyValueStore(
      'redis://localhost',
      { info: () => undefined, error: (message) => errors.push(message) },
      () => client
    )

    assert.equal(await store.get('key'), 'value of key')
    await store.set('key', 1)
    await store.set('key', 2, 500)
    await store.delete(['a', 'b'])
    assert.deepEqual(await store.keys('a-'), ['a-1', 'a-2', 'a-3'])
    await store.close()
    client.quit = async () => Promise.reject(new Error('not connected'))
    await store.close()
    assert.deepEqual(calls, [
      'key:1',
      'key:2:PX:500',
      'del a b',
      'scan 0 MATCH a-* COUNT 1000',
      'scan 7 MATCH a-* COUNT 1000',
      'quit',
      'disconnect',
    ])

    // 接続の問題は、つながり直すまで1度だけ記録する
    for (const name of ['error', 'error', 'ready', 'error']) listeners.get(name)?.(new Error())
    assert.equal(errors.length, 2)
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
})
