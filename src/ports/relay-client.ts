import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

export interface RelaySubscriptionHandlers {
  onEvent(event: Event): Promise<void>
  onEndOfStoredEvents?(): Promise<void>
}

export type RelayConnectionState = 'idle' | 'connecting' | 'connected' | 'backoff' | 'closed'

export interface RelayStatus {
  state: RelayConnectionState
  reconnectAttempts: number
  connectedAt: number | null
  disconnectedAt: number | null
  lastEventAt: number | null
  publishQueueSize: number
}

export interface RelaySubscription {
  close(): void
}

export interface RelayClient {
  connect(): Promise<void>
  getStatus(): RelayStatus
  publish(event: Event): Promise<string>
  subscribe(filters: readonly Filter[], handlers: RelaySubscriptionHandlers): RelaySubscription
  close(): void
}
