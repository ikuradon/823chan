import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

export interface RelaySubscriptionHandlers {
  onEvent(event: Event): Promise<void>
  onEndOfStoredEvents?(): Promise<void>
}

export interface RelayClient {
  connect(): Promise<void>
  publish(event: Event): Promise<string>
  subscribe(filters: readonly Filter[], handlers: RelaySubscriptionHandlers): void
  close(): void
}
