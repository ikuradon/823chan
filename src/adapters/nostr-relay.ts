import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay'
import WebSocket from 'ws'

import { RelayConnectionSupervisor } from '@/adapters/relay-connection-supervisor.js'
import type { Logger } from '@/ports/logger.js'
import type {
  PublishOptions,
  RelayClient,
  RelayStatus,
  RelaySubscription,
  RelaySubscriptionHandlers,
  SubscribeOptions,
} from '@/ports/relay-client.js'

useWebSocketImplementation(WebSocket)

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
      eoseTimeout?: number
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
  random?: () => number
  now?: () => number
}

export class NostrRelayClient implements RelayClient {
  private readonly supervisor: RelayConnectionSupervisor

  constructor(url: string, options: NostrRelayClientOptions = {}) {
    const transportFactory =
      options.transportFactory ??
      ((relayUrl: string) =>
        new Relay(relayUrl, {
          enablePing: true,
          enableReconnect: false,
        }))
    const logger = options.logger ?? {
      info: () => undefined,
      error: () => undefined,
    }
    this.supervisor = new RelayConnectionSupervisor(url, {
      ...options,
      transportFactory,
      logger,
    })
  }

  connect(): Promise<void> {
    return this.supervisor.connect()
  }

  getStatus(): RelayStatus {
    return this.supervisor.getStatus()
  }

  publish(event: Event, options?: PublishOptions): Promise<string> {
    return this.supervisor.publish(event, options)
  }

  subscribe(
    filters: readonly Filter[],
    handlers: RelaySubscriptionHandlers,
    options?: SubscribeOptions
  ): RelaySubscription {
    return this.supervisor.subscribe(filters, handlers, options)
  }

  close(): void {
    this.supervisor.close()
  }
}
