import type { Event } from 'nostr-tools/core'

import type { PublishOptions } from '@/ports/relay-client.js'

export interface Publisher {
  reply(content: string, target: Event, options?: PublishOptions): Promise<void>
  post(content: string, original?: Event | null, options?: PublishOptions): Promise<void>
  reaction(content: string, target: Event): Promise<void>
}
