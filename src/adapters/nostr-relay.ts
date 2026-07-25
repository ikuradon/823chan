import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import { Relay, useWebSocketImplementation } from 'nostr-tools/relay'
import WebSocket from 'ws'

import type { RelayClient, RelaySubscriptionHandlers } from '@/ports/relay-client.js'

useWebSocketImplementation(WebSocket)

export interface RelayTransport {
  connect(): Promise<void>
  publish(event: Event): Promise<string>
  subscribe(
    filters: Filter[],
    handlers: {
      onevent(event: Event): void
      oneose?: () => void
    }
  ): unknown
  close(): void
}

export class NostrRelayClient implements RelayClient {
  private readonly relay: RelayTransport

  constructor(url: string, relay?: RelayTransport) {
    this.relay =
      relay ??
      new Relay(url, {
        enablePing: true,
        enableReconnect: true,
      })
  }

  connect(): Promise<void> {
    return this.relay.connect()
  }

  publish(event: Event): Promise<string> {
    return this.relay.publish(event)
  }

  subscribe(filters: readonly Filter[], handlers: RelaySubscriptionHandlers): void {
    this.relay.subscribe([...filters], {
      onevent: (event) => {
        void handlers.onEvent(event)
      },
      oneose:
        handlers.onEndOfStoredEvents === undefined
          ? undefined
          : () => {
              void handlers.onEndOfStoredEvents?.()
            },
    })
  }

  close(): void {
    this.relay.close()
  }
}
