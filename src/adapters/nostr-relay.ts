import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay'
import WebSocket from 'ws'

import type { Logger } from '@/ports/logger.js'
import type {
  RelayClient,
  RelayConnectionState,
  RelayStatus,
  RelaySubscription,
  RelaySubscriptionHandlers,
} from '@/ports/relay-client.js'

useWebSocketImplementation(WebSocket)

const DEFAULT_RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 60_000]
const DEFAULT_RECONNECT_OVERLAP_SECONDS = 5
const DEFAULT_RECOVERY_WINDOW_SECONDS = 60
const DEFAULT_DEDUPE_TTL_MS = 120_000
const DEFAULT_DEDUPE_MAX_SIZE = 10_000
const DEFAULT_PUBLISH_QUEUE_LIMIT = 100
const DEFAULT_PUBLISH_TTL_MS = 60_000
const DEFAULT_PUBLISH_RETRY_DELAY_MS = 1_000

export interface RelayTransportSubscription {
  close(reason?: string): void
}

export interface RelayTransport {
  connected: boolean
  onclose: (() => void) | null
  connect(): Promise<void>
  publish(event: Event): Promise<string>
  subscribe(
    filters: Filter[],
    handlers: {
      onevent(event: Event): void
      oneose?: () => void
    }
  ): RelayTransportSubscription
  close(): void
}

export type RelayTransportFactory = (url: string) => RelayTransport

export interface NostrRelayClientOptions {
  transportFactory?: RelayTransportFactory
  logger?: Logger
  reconnectBackoffMs?: readonly number[]
  reconnectOverlapSeconds?: number
  recoveryWindowSeconds?: number
  dedupeTtlMs?: number
  dedupeMaxSize?: number
  publishQueueLimit?: number
  publishTtlMs?: number
  publishRetryDelayMs?: number
  random?: () => number
  now?: () => number
}

interface ManagedSubscription {
  id: number
  filters: Filter[]
  handlers: RelaySubscriptionHandlers
  active?: RelayTransportSubscription
  activationCount: number
  lastEventCreatedAt?: number
  seenEventIds: Map<string, number>
  closed: boolean
}

interface QueuedPublish {
  event: Event
  resolve(reason: string): void
  reject(error: Error): void
  expiresAt: number
  timeout: ReturnType<typeof setTimeout>
  settled: boolean
}

interface ConnectionWaiter {
  resolve(): void
  reject(error: Error): void
}

export class NostrRelayClient implements RelayClient {
  private readonly transportFactory: RelayTransportFactory
  private readonly logger: Logger
  private readonly reconnectBackoffMs: readonly number[]
  private readonly reconnectOverlapSeconds: number
  private readonly recoveryWindowSeconds: number
  private readonly dedupeTtlMs: number
  private readonly dedupeMaxSize: number
  private readonly publishQueueLimit: number
  private readonly publishTtlMs: number
  private readonly publishRetryDelayMs: number
  private readonly random: () => number
  private readonly now: () => number
  private readonly subscriptions = new Map<number, ManagedSubscription>()
  private readonly connectionWaiters: ConnectionWaiter[] = []
  private readonly publishQueue: QueuedPublish[] = []
  private state: RelayConnectionState = 'idle'
  private reconnectAttempts = 0
  private connectedAt: number | null = null
  private disconnectedAt: number | null = null
  private lastEventAt: number | null = null
  private relay?: RelayTransport
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private publishRetryTimer?: ReturnType<typeof setTimeout>
  private activePublish?: QueuedPublish
  private nextSubscriptionId = 1
  private generation = 0
  private flushingPublishes = false
  private closed = false

  constructor(
    private readonly url: string,
    options: NostrRelayClientOptions = {}
  ) {
    this.transportFactory =
      options.transportFactory ??
      ((relayUrl) =>
        new Relay(relayUrl, {
          enablePing: true,
          enableReconnect: false,
        }))
    this.logger = options.logger ?? {
      info: () => undefined,
      error: () => undefined,
    }
    this.reconnectBackoffMs = normalizePositiveList(
      options.reconnectBackoffMs,
      DEFAULT_RECONNECT_BACKOFF_MS
    )
    this.reconnectOverlapSeconds = normalizeNonNegativeNumber(
      options.reconnectOverlapSeconds,
      DEFAULT_RECONNECT_OVERLAP_SECONDS
    )
    this.recoveryWindowSeconds = normalizeNonNegativeNumber(
      options.recoveryWindowSeconds,
      DEFAULT_RECOVERY_WINDOW_SECONDS
    )
    this.dedupeTtlMs = normalizePositiveNumber(options.dedupeTtlMs, DEFAULT_DEDUPE_TTL_MS)
    this.dedupeMaxSize = normalizePositiveInteger(options.dedupeMaxSize, DEFAULT_DEDUPE_MAX_SIZE)
    this.publishQueueLimit = normalizePositiveInteger(
      options.publishQueueLimit,
      DEFAULT_PUBLISH_QUEUE_LIMIT
    )
    this.publishTtlMs = normalizePositiveNumber(options.publishTtlMs, DEFAULT_PUBLISH_TTL_MS)
    this.publishRetryDelayMs = normalizeNonNegativeNumber(
      options.publishRetryDelayMs,
      DEFAULT_PUBLISH_RETRY_DELAY_MS
    )
    this.random = options.random ?? Math.random
    this.now = options.now ?? Date.now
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
      publishQueueSize: this.publishQueue.length + (this.activePublish === undefined ? 0 : 1),
    }
  }

  publish(event: Event): Promise<string> {
    if (this.closed) {
      return Promise.reject(new Error('リレー接続は終了しています'))
    }
    if (
      this.publishQueue.length + (this.activePublish === undefined ? 0 : 1) >=
      this.publishQueueLimit
    ) {
      return Promise.reject(new Error('リレーのpublish queueが上限に達しました'))
    }

    return new Promise<string>((resolve, reject) => {
      const expiresAt = this.now() + this.publishTtlMs
      const entry: QueuedPublish = {
        event,
        resolve,
        reject,
        expiresAt,
        timeout: setTimeout(() => {
          this.expirePublish(entry)
        }, this.publishTtlMs),
        settled: false,
      }
      this.publishQueue.push(entry)
      this.flushPublishes()
    })
  }

  subscribe(filters: readonly Filter[], handlers: RelaySubscriptionHandlers): RelaySubscription {
    if (this.closed) {
      throw new Error('終了済みのリレー接続にはsubscribeできません')
    }
    if (filters.length === 0) {
      throw new Error('リレーのsubscriptionには1件以上のfilterが必要です')
    }

    const subscription: ManagedSubscription = {
      id: this.nextSubscriptionId,
      filters: structuredClone([...filters]),
      handlers,
      activationCount: 0,
      seenEventIds: new Map(),
      closed: false,
    }
    this.nextSubscriptionId += 1
    this.subscriptions.set(subscription.id, subscription)

    if (this.relay !== undefined && this.state === 'connected') {
      const relay = this.relay
      const generation = this.generation
      try {
        this.activateSubscription(subscription, relay, generation)
      } catch (error) {
        this.handleConnectionFailure(relay, generation, error)
      }
    }

    return {
      close: () => {
        if (subscription.closed) {
          return
        }
        subscription.closed = true
        subscription.active?.close('subscription closed by caller')
        subscription.active = undefined
        subscription.seenEventIds.clear()
        this.subscriptions.delete(subscription.id)
      },
    }
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.generation += 1
    this.clearReconnectTimer()
    this.clearPublishRetryTimer()

    const error = new Error('リレー接続を終了しました')
    for (const waiter of this.connectionWaiters.splice(0)) {
      waiter.reject(error)
    }
    for (const entry of [...this.publishQueue]) {
      this.rejectPublish(entry, error)
    }
    this.publishQueue.splice(0)
    if (this.activePublish !== undefined) {
      this.rejectPublish(this.activePublish, error)
    }

    const relay = this.relay
    this.relay = undefined
    if (relay !== undefined) {
      relay.onclose = null
      relay.close()
    }
    for (const subscription of this.subscriptions.values()) {
      subscription.active = undefined
      subscription.closed = true
      subscription.seenEventIds.clear()
    }
    this.subscriptions.clear()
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
      this.activateSubscriptions(relay, generation)
      for (const waiter of this.connectionWaiters.splice(0)) {
        waiter.resolve()
      }
      this.flushPublishes()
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
    for (const subscription of this.subscriptions.values()) {
      subscription.active = undefined
    }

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

  private activateSubscriptions(relay: RelayTransport, generation: number): void {
    for (const subscription of this.subscriptions.values()) {
      this.activateSubscription(subscription, relay, generation)
    }
  }

  private activateSubscription(
    subscription: ManagedSubscription,
    relay: RelayTransport,
    generation: number
  ): void {
    if (subscription.closed) {
      return
    }

    const filters = this.createActivationFilters(subscription)
    const handleEndOfStoredEvents = subscription.handlers.onEndOfStoredEvents
    subscription.active = relay.subscribe(filters, {
      onevent: (event) => {
        if (
          this.closed ||
          subscription.closed ||
          this.generation !== generation ||
          this.relay !== relay
        ) {
          return
        }
        this.handleSubscriptionEvent(subscription, event)
      },
      oneose:
        handleEndOfStoredEvents === undefined
          ? undefined
          : () => {
              if (
                this.closed ||
                subscription.closed ||
                this.generation !== generation ||
                this.relay !== relay
              ) {
                return
              }
              void handleEndOfStoredEvents().catch((error: unknown) => {
                this.logger.error('リレーのEOSE処理に失敗しました', error)
              })
            },
    })
    subscription.activationCount += 1
  }

  private createActivationFilters(subscription: ManagedSubscription): Filter[] {
    const filters = structuredClone(subscription.filters)
    if (subscription.activationCount === 0) {
      return filters
    }

    const currentUnixTime = Math.floor(this.now() / 1_000)
    const recoverySince = currentUnixTime - this.recoveryWindowSeconds
    const lastEventSince =
      subscription.lastEventCreatedAt === undefined
        ? recoverySince
        : subscription.lastEventCreatedAt - this.reconnectOverlapSeconds

    return filters.map((filter) => ({
      ...filter,
      since: Math.max(filter.since ?? Number.NEGATIVE_INFINITY, recoverySince, lastEventSince),
    }))
  }

  private handleSubscriptionEvent(subscription: ManagedSubscription, event: Event): void {
    const receivedAt = this.now()
    const receivedAtUnixTime = Math.floor(receivedAt / 1_000)
    this.lastEventAt = receivedAt
    subscription.lastEventCreatedAt = Math.max(
      subscription.lastEventCreatedAt ?? Math.min(event.created_at, receivedAtUnixTime),
      Math.min(event.created_at, receivedAtUnixTime)
    )
    this.pruneSeenEvents(subscription, receivedAt)
    if (subscription.seenEventIds.has(event.id)) {
      return
    }

    subscription.seenEventIds.set(event.id, receivedAt)
    while (subscription.seenEventIds.size > this.dedupeMaxSize) {
      const oldestId = subscription.seenEventIds.keys().next().value as string | undefined
      if (oldestId === undefined) {
        break
      }
      subscription.seenEventIds.delete(oldestId)
    }

    void subscription.handlers.onEvent(event).catch((error: unknown) => {
      this.logger.error('リレーeventの処理に失敗しました', error)
    })
  }

  private pruneSeenEvents(subscription: ManagedSubscription, receivedAt: number): void {
    const expiresBefore = receivedAt - this.dedupeTtlMs
    for (const [eventId, seenAt] of subscription.seenEventIds) {
      if (seenAt > expiresBefore) {
        break
      }
      subscription.seenEventIds.delete(eventId)
    }
  }

  private flushPublishes(): void {
    if (
      this.closed ||
      this.flushingPublishes ||
      this.state !== 'connected' ||
      this.relay === undefined
    ) {
      return
    }

    this.flushingPublishes = true
    void this.runPublishQueue().finally(() => {
      this.flushingPublishes = false
      if (
        !this.closed &&
        this.state === 'connected' &&
        this.publishQueue.length > 0 &&
        this.publishRetryTimer === undefined
      ) {
        this.flushPublishes()
      }
    })
  }

  private async runPublishQueue(): Promise<void> {
    while (!this.closed && this.state === 'connected' && this.relay !== undefined) {
      const entry = this.publishQueue.shift()
      if (entry === undefined) {
        return
      }
      if (entry.settled) {
        continue
      }
      if (entry.expiresAt <= this.now()) {
        this.rejectPublish(entry, new Error('リレーへのpublish待機が期限切れになりました'))
        continue
      }

      const relay = this.relay
      this.activePublish = entry
      try {
        const reason = await relay.publish(entry.event)
        this.resolvePublish(entry, reason)
      } catch (error) {
        if (entry.settled || this.closed) {
          continue
        } else if (isDuplicatePublish(error)) {
          this.resolvePublish(entry, error instanceof Error ? error.message : 'duplicate')
        } else if (this.isTransientPublishFailure(relay, error)) {
          this.activePublish = undefined
          this.publishQueue.unshift(entry)
          if (this.relay === relay && this.state === 'connected') {
            this.schedulePublishRetry()
          }
          return
        } else {
          this.rejectPublish(entry, toError(error))
        }
      } finally {
        if (this.activePublish === entry) {
          this.activePublish = undefined
        }
      }
    }
  }

  private isTransientPublishFailure(relay: RelayTransport, error: unknown): boolean {
    if (!relay.connected || this.relay !== relay || this.state !== 'connected') {
      return true
    }
    const message = error instanceof Error ? error.message : String(error)
    return /timed out|closed connection|connection closed|websocket/i.test(message)
  }

  private schedulePublishRetry(): void {
    if (this.publishRetryTimer !== undefined) {
      return
    }
    this.publishRetryTimer = setTimeout(() => {
      this.publishRetryTimer = undefined
      this.flushPublishes()
    }, this.publishRetryDelayMs)
  }

  private expirePublish(entry: QueuedPublish): void {
    if (entry.settled) {
      return
    }
    const queueIndex = this.publishQueue.indexOf(entry)
    if (queueIndex >= 0) {
      this.publishQueue.splice(queueIndex, 1)
    }
    this.rejectPublish(entry, new Error('リレーへのpublish待機が期限切れになりました'))
  }

  private resolvePublish(entry: QueuedPublish, reason: string): void {
    if (entry.settled) {
      return
    }
    entry.settled = true
    clearTimeout(entry.timeout)
    entry.resolve(reason)
  }

  private rejectPublish(entry: QueuedPublish, error: Error): void {
    if (entry.settled) {
      return
    }
    entry.settled = true
    clearTimeout(entry.timeout)
    entry.reject(error)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }

  private clearPublishRetryTimer(): void {
    if (this.publishRetryTimer !== undefined) {
      clearTimeout(this.publishRetryTimer)
      this.publishRetryTimer = undefined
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

function normalizePositiveNumber(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value <= 0 ? fallback : value
}

function normalizeNonNegativeNumber(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value < 0 ? fallback : value
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isInteger(value) || value <= 0 ? fallback : value
}

function isDuplicatePublish(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /^duplicate:/i.test(message)
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
