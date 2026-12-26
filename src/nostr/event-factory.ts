import { randomUUID } from 'node:crypto'
import type { Event, EventTemplate } from 'nostr-tools/core'
import { finalizeEvent } from 'nostr-tools/pure'

import type { Clock } from '@/core/clock.js'

/** Blossomのtokenの有効秒数。uploadのtimeoutとserverとの時計のずれを含めて足りる長さ。 */
const BLOSSOM_TOKEN_LIFETIME_SECONDS = 300

export class EventFactory {
  constructor(
    private readonly privateKey: Uint8Array,
    private readonly clock: Clock
  ) {}

  reply(content: string, targetEvent: Event): Event {
    const tags: string[][] = []
    const eventTags = targetEvent.tags.filter((tag) => tag[0] === 'e')

    if (targetEvent.kind === 42) {
      tags.push(...eventTags)
    } else if (eventTags.length > 0) {
      tags.push(eventTags.findLast(([, , , marker]) => marker === 'root') ?? eventTags[0])
    }

    tags.push(['e', targetEvent.id], ['p', targetEvent.pubkey])

    return this.finalize({
      kind: targetEvent.kind,
      content,
      tags,
      created_at: targetEvent.created_at + 1,
    })
  }

  post(content: string, originalEvent: Event | null = null): Event {
    const tags: string[][] = []

    if (originalEvent?.kind === 42) {
      tags.push(['e', originalEvent.id])
      tags.push(...originalEvent.tags.filter((tag) => tag[0] === 'e'))
    }

    return this.finalize({
      kind: originalEvent?.kind ?? 1,
      content,
      tags,
      created_at: originalEvent === null ? this.clock.unixTime() + 1 : originalEvent.created_at + 1,
    })
  }

  reaction(content: string, targetEvent: Event): Event {
    return this.finalize({
      kind: 7,
      content,
      tags: [
        ['e', targetEvent.id],
        ['p', targetEvent.pubkey],
      ],
      created_at: this.clock.unixTime() + 1,
    })
  }

  /** Blossomの認可token（BUD-11）。relayへは送らない。 */
  blossomUpload(content: string, sha256: string, serverDomain: string): Event {
    const now = this.clock.unixTime()
    return this.finalize({
      kind: 24242,
      content,
      tags: [
        ['t', 'upload'],
        ['x', sha256],
        ['expiration', String(now + BLOSSOM_TOKEN_LIFETIME_SECONDS)],
        ['server', serverDomain],
        // 同じ画像を同じ秒に送ってもevent idを変える（使用済みのtokenはserverに拒否される）
        ['nonce', randomUUID()],
      ],
      created_at: now,
    })
  }

  private finalize(event: EventTemplate): Event {
    return finalizeEvent(event, this.privateKey)
  }
}
