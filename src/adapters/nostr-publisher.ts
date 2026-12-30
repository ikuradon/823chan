import type { Event } from 'nostr-tools/core'

import { EventFactory } from '@/nostr/event-factory.js'
import type { Logger } from '@/ports/logger.js'
import type { Publisher } from '@/ports/publisher.js'
import type { PublishOptions } from '@/ports/relay-client.js'

export interface RelayPublisher {
  publish(event: Event, options?: PublishOptions): Promise<string>
}

export class NostrPublisher implements Publisher {
  constructor(
    private readonly relay: RelayPublisher,
    private readonly eventFactory: EventFactory,
    private readonly logger: Logger
  ) {}

  async reply(content: string, target: Event, options?: PublishOptions): Promise<void> {
    await this.publish(this.eventFactory.reply(content, target), options)
  }

  async post(
    content: string,
    original: Event | null = null,
    options?: PublishOptions
  ): Promise<void> {
    await this.publish(this.eventFactory.post(content, original), options)
  }

  async reaction(content: string, target: Event): Promise<void> {
    await this.publish(this.eventFactory.reaction(content, target))
  }

  private async publish(event: Event, options?: PublishOptions): Promise<void> {
    try {
      await this.relay.publish(event, options)
      this.logger.info('eventをpublishしました', { eventId: event.id, kind: event.kind })
    } catch (error) {
      this.logger.error('eventのpublishに失敗しました', error)
      throw error
    }
  }
}
