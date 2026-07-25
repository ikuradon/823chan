import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { ReplySafety } from '@/nostr/reply-safety.js'

describe('ReplySafety', () => {
  it('60秒より古いeventを拒否する', () => {
    const safety = new ReplySafety(clockAt(1_000))
    assert.equal(safety.canReply(event({ created_at: 939 })), false)
  })

  it('同じpubkeyのcooldown中は拒否する', () => {
    let now = 1_000
    const safety = new ReplySafety({
      now: () => new Date(now * 1_000),
      unixTime: () => now,
    })

    assert.equal(safety.canReply(event()), true)
    now += 4
    assert.equal(safety.canReply(event()), false)
    now += 1
    assert.equal(safety.canReply(event()), true)
  })

  it('pubkeyごとにcooldownを管理する', () => {
    const safety = new ReplySafety(clockAt(1_000))

    assert.equal(safety.canReply(event({ pubkey: 'first' })), true)
    assert.equal(safety.canReply(event({ pubkey: 'second' })), true)
  })
})

function clockAt(unixTime: number) {
  return {
    now: () => new Date(unixTime * 1_000),
    unixTime: () => unixTime,
  }
}

function event(overrides: Partial<Event> = {}): Event {
  return {
    id: 'event-id',
    pubkey: 'pubkey',
    kind: 1,
    content: 'content',
    tags: [],
    created_at: 1_000,
    sig: 'signature',
    ...overrides,
  }
}
