import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import type { Logger } from '@/ports/logger.js'
import type {
  RelaySubscription,
  RelaySubscriptionHandlers,
  SubscribeOptions,
} from '@/ports/relay-client.js'
import type { RelayTransport, RelayTransportSubscription } from '@/adapters/nostr-relay.js'

const DEFAULT_RECONNECT_OVERLAP_SECONDS = 5
const DEFAULT_RECOVERY_WINDOW_SECONDS = 60
const DEFAULT_DEDUPE_TTL_MS = 120_000
const DEFAULT_DEDUPE_MAX_SIZE = 10_000

export interface ActiveRelaySession {
  relay: RelayTransport
  generation: number
}

export interface RelaySubscriptionRegistryOptions {
  logger: Logger
  reconnectOverlapSeconds?: number
  recoveryWindowSeconds?: number
  dedupeTtlMs?: number
  dedupeMaxSize?: number
  now(): number
  getActiveSession(): ActiveRelaySession | undefined
  isActiveSession(session: ActiveRelaySession): boolean
  onActivationFailure(session: ActiveRelaySession, error: unknown): void
  onEventReceived(receivedAt: number): void
}

interface ManagedSubscription {
  id: number
  filters: Filter[]
  handlers: RelaySubscriptionHandlers
  options: SubscribeOptions
  active?: RelayTransportSubscription
  activationCount: number
  lastEventCreatedAt?: number
  seenEventIds: Map<string, number>
  closed: boolean
}

export class RelaySubscriptionRegistry {
  private readonly logger: Logger
  private readonly reconnectOverlapSeconds: number
  private readonly recoveryWindowSeconds: number
  private readonly dedupeTtlMs: number
  private readonly dedupeMaxSize: number
  private readonly now: () => number
  private readonly getActiveSession: () => ActiveRelaySession | undefined
  private readonly isActiveSession: (session: ActiveRelaySession) => boolean
  private readonly onActivationFailure: (session: ActiveRelaySession, error: unknown) => void
  private readonly onEventReceived: (receivedAt: number) => void
  private readonly subscriptions = new Map<number, ManagedSubscription>()
  private nextSubscriptionId = 1
  private closed = false

  constructor(options: RelaySubscriptionRegistryOptions) {
    this.logger = options.logger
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
    this.now = options.now
    this.getActiveSession = options.getActiveSession
    this.isActiveSession = options.isActiveSession
    this.onActivationFailure = options.onActivationFailure
    this.onEventReceived = options.onEventReceived
  }

  subscribe(
    filters: readonly Filter[],
    handlers: RelaySubscriptionHandlers,
    options: SubscribeOptions = {}
  ): RelaySubscription {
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
      options,
      activationCount: 0,
      seenEventIds: new Map(),
      closed: false,
    }
    this.nextSubscriptionId += 1
    this.subscriptions.set(subscription.id, subscription)

    const session = this.getActiveSession()
    if (session !== undefined) {
      try {
        this.activateSubscription(subscription, session)
      } catch (error) {
        this.onActivationFailure(session, error)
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

  activateAll(session: ActiveRelaySession): void {
    for (const subscription of this.subscriptions.values()) {
      this.activateSubscription(subscription, session)
    }
  }

  deactivateAll(): void {
    for (const subscription of this.subscriptions.values()) {
      subscription.active = undefined
    }
  }

  closeAll(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    for (const subscription of this.subscriptions.values()) {
      subscription.active?.close('relay client closed')
      subscription.active = undefined
      subscription.closed = true
      subscription.seenEventIds.clear()
    }
    this.subscriptions.clear()
  }

  private activateSubscription(
    subscription: ManagedSubscription,
    session: ActiveRelaySession
  ): void {
    if (subscription.closed) {
      return
    }

    const filters = this.createActivationFilters(subscription)
    const handleEndOfStoredEvents = subscription.handlers.onEndOfStoredEvents
    subscription.active = session.relay.subscribe(filters, {
      onevent: (event) => {
        if (this.closed || subscription.closed || !this.isActiveSession(session)) {
          return
        }
        this.handleSubscriptionEvent(subscription, event)
      },
      oneose:
        handleEndOfStoredEvents === undefined
          ? undefined
          : () => {
              if (this.closed || subscription.closed || !this.isActiveSession(session)) {
                return
              }
              void handleEndOfStoredEvents().catch((error: unknown) => {
                this.logger.error('リレーのEOSE処理に失敗しました', error)
              })
            },
      ...(subscription.options.endOfStoredEventsTimeoutMs === undefined
        ? {}
        : { eoseTimeout: subscription.options.endOfStoredEventsTimeoutMs }),
    })
    subscription.activationCount += 1
  }

  private createActivationFilters(subscription: ManagedSubscription): Filter[] {
    const filters = structuredClone(subscription.filters)
    if (subscription.activationCount === 0 || subscription.options.fullHistory === true) {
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
    this.onEventReceived(receivedAt)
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
