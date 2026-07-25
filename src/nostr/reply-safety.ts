import type { Event } from 'nostr-tools/core'

import type { Clock } from '@/core/clock.js'

export interface ReplySafetyOptions {
  maximumEventAgeSeconds?: number
  cooldownSeconds?: number
}

export class ReplySafety {
  private readonly lastReplyTimeByPubkey = new Map<string, number>()
  private readonly maximumEventAgeSeconds: number
  private readonly cooldownSeconds: number

  constructor(
    private readonly clock: Clock,
    options: ReplySafetyOptions = {}
  ) {
    this.maximumEventAgeSeconds = options.maximumEventAgeSeconds ?? 60
    this.cooldownSeconds = options.cooldownSeconds ?? 5
  }

  canReply(event: Event): boolean {
    const now = this.clock.unixTime()
    if (event.created_at < now - this.maximumEventAgeSeconds) {
      return false
    }

    const lastReplyTime = this.lastReplyTimeByPubkey.get(event.pubkey)
    if (lastReplyTime !== undefined && now - lastReplyTime < this.cooldownSeconds) {
      return false
    }

    this.lastReplyTimeByPubkey.set(event.pubkey, now)
    return true
  }
}
