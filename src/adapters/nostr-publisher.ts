import type { Event } from 'nostr-tools/core'

import { EventFactory } from '@/nostr/event-factory.js'
import type { Logger } from '@/ports/logger.js'
import type { Publisher } from '@/ports/publisher.js'

export interface RelayPublisher {
  publish(event: Event): Promise<string>
}

export class NostrPublisher implements Publisher {
  constructor(
    private readonly relay: RelayPublisher,
    private readonly eventFactory: EventFactory,
    private readonly logger: Logger
  ) {}

  async reply(content: string, target: Event): Promise<void> {
    await this.publish(this.eventFactory.reply(content, target))
  }

  async post(content: string, original: Event | null = null): Promise<void> {
    await this.publish(this.eventFactory.post(content, original))
  }

  async reaction(content: string, target: Event): Promise<void> {
    await this.publish(this.eventFactory.reaction(content, target))
  }

  private async publish(event: Event): Promise<void> {
    try {
      await this.relay.publish(event)
      this.logger.info('eventをpublishしました', { eventId: event.id, kind: event.kind })
    } catch (error) {
      this.logger.error('eventのpublishに失敗しました', error)
      throw error
    }
  }
}
