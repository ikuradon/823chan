import type { Event } from 'nostr-tools/core'

export interface Publisher {
  reply(content: string, target: Event): Promise<void>
  post(content: string, original?: Event | null): Promise<void>
  reaction(content: string, target: Event): Promise<void>
}
