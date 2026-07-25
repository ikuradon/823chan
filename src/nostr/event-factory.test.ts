import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { EventFactory } from '@/nostr/event-factory.js'

const clock = {
  now: () => new Date(1_700_000_000_000),
  unixTime: () => 1_700_000_000,
}
const factory = new EventFactory(new Uint8Array(32).fill(1), clock)

describe('EventFactory', () => {
  it('kind 1のreplyでrootと対象eventとpubkeyを設定する', () => {
    const target = event({
      tags: [
        ['e', 'reply-event', '', 'reply'],
        ['e', 'root-event', '', 'root'],
      ],
    })

    const reply = factory.reply('reply', target)

    assert.equal(reply.kind, 1)
    assert.equal(reply.content, 'reply')
    assert.equal(reply.created_at, target.created_at + 1)
    assert.deepEqual(reply.tags, [
      ['e', 'root-event', '', 'root'],
      ['e', target.id],
      ['p', target.pubkey],
    ])
  })

  it('root markerがない場合は最初のe tagを引き継ぐ', () => {
    const target = event({ tags: [['e', 'first-event']] })

    assert.deepEqual(factory.reply('reply', target).tags, [
      ['e', 'first-event'],
      ['e', target.id],
      ['p', target.pubkey],
    ])
  })

  it('kind 42のreplyですべてのe tagを引き継ぐ', () => {
    const target = event({
      kind: 42,
      tags: [
        ['e', 'channel'],
        ['e', 'thread'],
      ],
    })

    assert.deepEqual(factory.reply('reply', target).tags, [
      ['e', 'channel'],
      ['e', 'thread'],
      ['e', target.id],
      ['p', target.pubkey],
    ])
  })

  it('通常postには現在時刻+1を設定する', () => {
    const post = factory.post('hello')

    assert.equal(post.kind, 1)
    assert.equal(post.created_at, clock.unixTime() + 1)
    assert.deepEqual(post.tags, [])
  })

  it('reactionに対象eventとpubkeyを設定する', () => {
    const target = event()
    const reaction = factory.reaction('⭐', target)

    assert.equal(reaction.kind, 7)
    assert.deepEqual(reaction.tags, [
      ['e', target.id],
      ['p', target.pubkey],
    ])
  })
})

function event(overrides: Partial<Event> = {}): Event {
  return {
    id: 'target-id',
    pubkey: 'target-pubkey',
    kind: 1,
    content: 'target',
    tags: [],
    created_at: 1_600_000_000,
    sig: 'target-signature',
    ...overrides,
  }
}
