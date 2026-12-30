import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import { RelayPublishQueue } from '@/adapters/relay-publish-queue.js'
import {
  RelaySubscriptionRegistry,
  type ActiveRelaySession,
} from '@/adapters/relay-subscription-registry.js'
import type {
  NostrRelayClientOptions,
  RelayTransport,
  RelayTransportFactory,
} from '@/adapters/nostr-relay.js'
import type { Logger } from '@/ports/logger.js'
import type {
  PublishOptions,
  RelayConnectionState,
  RelayStatus,
  RelaySubscription,
  RelaySubscriptionHandlers,
  SubscribeOptions,
} from '@/ports/relay-client.js'

const DEFAULT_RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 60_000]

export interface RelayConnectionSupervisorOptions extends Omit<
  NostrRelayClientOptions,
  'transportFactory' | 'logger'
> {
  transportFactory: RelayTransportFactory
  logger: Logger
}

interface ConnectionWaiter {
  resolve(): void
  reject(error: Error): void
}

export class RelayConnectionSupervisor {
  private readonly transportFactory: RelayTransportFactory
  private readonly logger: Logger
  private readonly reconnectBackoffMs: readonly number[]
  private readonly random: () => number
  private readonly now: () => number
  private readonly subscriptions: RelaySubscriptionRegistry
  private readonly publishQueue: RelayPublishQueue
  private readonly connectionWaiters: ConnectionWaiter[] = []
  private state: RelayConnectionState = 'idle'
  private reconnectAttempts = 0
  private connectedAt: number | null = null
  private disconnectedAt: number | null = null
  private lastEventAt: number | null = null
  private relay?: RelayTransport
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private generation = 0
  private closed = false

  constructor(
    private readonly url: string,
    options: RelayConnectionSupervisorOptions
  ) {
    this.transportFactory = options.transportFactory
    this.logger = options.logger
    this.reconnectBackoffMs = normalizePositiveList(
      options.reconnectBackoffMs,
      DEFAULT_RECONNECT_BACKOFF_MS
    )
    this.random = options.random ?? Math.random
    this.now = options.now ?? Date.now
    this.subscriptions = new RelaySubscriptionRegistry({
      logger: this.logger,
      reconnectOverlapSeconds: options.reconnectOverlapSeconds,
      recoveryWindowSeconds: options.recoveryWindowSeconds,
      dedupeTtlMs: options.dedupeTtlMs,
      dedupeMaxSize: options.dedupeMaxSize,
      now: this.now,
      getActiveSession: () => this.getActiveSession(),
      isActiveSession: (session) => this.isActiveSession(session),
      onActivationFailure: (session, error) => {
        this.handleConnectionFailure(session.relay, session.generation, error)
      },
      onEventReceived: (receivedAt) => {
        this.lastEventAt = receivedAt
      },
    })
    this.publishQueue = new RelayPublishQueue({
      publishQueueLimit: options.publishQueueLimit,
      publishTtlMs: options.publishTtlMs,
      now: this.now,
      getConnectedRelay: () => this.getConnectedRelay(),
      onTransientFailure: (relay, error) => {
        const session = this.getActiveSession()
        if (session?.relay === relay) {
          this.handleConnectionFailure(relay, session.generation, error)
        }
      },
    })
  }

  connect(): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error('終了済みのリレー接続は再開できません'))
    }
    if (this.state === 'connected') {
      return Promise.resolve()
    }

    const result = new Promise<void>((resolve, reject) => {
      this.connectionWaiters.push({ resolve, reject })
    })
    this.ensureConnection()
    return result
  }

  getStatus(): RelayStatus {
    return {
      state: this.state,
      reconnectAttempts: this.reconnectAttempts,
      connectedAt: this.connectedAt,
      disconnectedAt: this.disconnectedAt,
      lastEventAt: this.lastEventAt,
      publishQueueSize: this.publishQueue.size,
    }
  }

  publish(event: Event, options?: PublishOptions): Promise<string> {
    return this.publishQueue.publish(event, options)
  }

  subscribe(
    filters: readonly Filter[],
    handlers: RelaySubscriptionHandlers,
    options?: SubscribeOptions
  ): RelaySubscription {
    return this.subscriptions.subscribe(filters, handlers, options)
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.generation += 1
    this.clearReconnectTimer()

    const error = new Error('リレー接続を終了しました')
    for (const waiter of this.connectionWaiters.splice(0)) {
      waiter.reject(error)
    }
    this.publishQueue.close(error)

    const relay = this.relay
    this.relay = undefined
    if (relay !== undefined) {
      relay.onclose = null
      relay.close()
    }
    this.subscriptions.closeAll()
    this.transition('closed')
  }

  private ensureConnection(): void {
    if (
      this.closed ||
      this.state === 'connecting' ||
      this.state === 'connected' ||
      this.reconnectTimer !== undefined
    ) {
      return
    }
    void this.attemptConnection()
  }

  private async attemptConnection(): Promise<void> {
    if (this.closed) {
      return
    }

    const generation = this.generation + 1
    this.generation = generation
    this.transition('connecting')

    let relay: RelayTransport
    try {
      relay = this.transportFactory(this.url)
    } catch (error) {
      this.handleConnectionFailure(undefined, generation, error)
      return
    }

    this.relay = relay
    relay.onclose = () => {
      this.handleConnectionFailure(relay, generation, new Error('リレー接続が切断されました'))
    }

    try {
      await relay.connect()
      if (this.closed || this.generation !== generation || this.relay !== relay) {
        relay.onclose = null
        relay.close()
        return
      }

      this.connectedAt = this.now()
      const recoveredAfterAttempts = this.reconnectAttempts
      this.reconnectAttempts = 0
      this.transition('connected', { recoveredAfterAttempts })
      this.subscriptions.activateAll({ relay, generation })
      for (const waiter of this.connectionWaiters.splice(0)) {
        waiter.resolve()
      }
      this.publishQueue.flush()
    } catch (error) {
      this.handleConnectionFailure(relay, generation, error)
    }
  }

  private handleConnectionFailure(
    relay: RelayTransport | undefined,
    generation: number,
    error: unknown
  ): void {
    if (
      this.closed ||
      this.generation !== generation ||
      (relay !== undefined && this.relay !== relay)
    ) {
      return
    }

    this.generation += 1
    if (relay !== undefined) {
      relay.onclose = null
      try {
        relay.close()
      } catch (closeError) {
        this.logger.error('切断済みリレーのcloseに失敗しました', closeError)
      }
    }
    this.relay = undefined
    this.disconnectedAt = this.now()
    this.subscriptions.deactivateAll()

    this.reconnectAttempts += 1
    const baseDelay =
      this.reconnectBackoffMs[
        Math.min(this.reconnectAttempts - 1, this.reconnectBackoffMs.length - 1)
      ] ?? DEFAULT_RECONNECT_BACKOFF_MS[0]
    const delay = Math.floor(this.random() * (baseDelay + 1))
    this.transition('backoff', { error, retryInMs: delay })
    this.logger.error('リレー接続に失敗しました', {
      error,
      reconnectAttempts: this.reconnectAttempts,
      retryInMs: delay,
    })
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.attemptConnection()
    }, delay)
  }

  private getActiveSession(): ActiveRelaySession | undefined {
    const relay = this.getConnectedRelay()
    return relay === undefined ? undefined : { relay, generation: this.generation }
  }

  private isActiveSession(session: ActiveRelaySession): boolean {
    return (
      !this.closed &&
      this.state === 'connected' &&
      this.generation === session.generation &&
      this.relay === session.relay
    )
  }

  private getConnectedRelay(): RelayTransport | undefined {
    return this.state === 'connected' ? this.relay : undefined
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private transition(state: RelayConnectionState, details?: unknown): void {
    if (this.state === state) {
      return
    }
    const previousState = this.state
    this.state = state
    this.logger.info('リレー接続状態が変化しました', {
      previousState,
      state,
      ...(details === undefined ? {} : { details }),
    })
  }
}

function normalizePositiveList(
  value: readonly number[] | undefined,
  fallback: readonly number[]
): readonly number[] {
  if (
    value === undefined ||
    value.length === 0 ||
    value.some((item) => !Number.isFinite(item) || item <= 0)
  ) {
    return fallback
  }
  return [...value]
}
