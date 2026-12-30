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

export type RelayPublishErrorCode =
  | 'client-closed'
  | 'queue-full'
  | 'queue-expired'
  | 'relay-rejected'

export class RelayPublishError extends Error {
  readonly retryable: boolean

  constructor(
    readonly code: RelayPublishErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'RelayPublishError'
    this.retryable = code === 'queue-full' || code === 'queue-expired'
  }
}

export interface PublishOptions {
  /** ほかのeventより先に送る。待ち行列の上限も別に数える。 */
  priority?: boolean
}

export interface SubscribeOptions {
  /** 再接続のときも、最近の分に限らずfilterどおりに読み直す。 */
  fullHistory?: boolean
  /** リレーが読み終わりを知らせないときに、終わったとみなすまでの時間。 */
  endOfStoredEventsTimeoutMs?: number
}

export interface RelayClient {
  connect(): Promise<void>
  getStatus(): RelayStatus
  publish(event: Event, options?: PublishOptions): Promise<string>
  subscribe(
    filters: readonly Filter[],
    handlers: RelaySubscriptionHandlers,
    options?: SubscribeOptions
  ): RelaySubscription
  close(): void
}
