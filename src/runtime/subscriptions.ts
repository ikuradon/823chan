import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import type { Clock } from '@/core/clock.js'
import type { CommandDefinition } from '@/core/command.js'
import { dispatchCommands } from '@/core/dispatcher.js'
import type { RandomSource } from '@/core/random.js'
import { type BotState, createDefaultUserState } from '@/core/state.js'
import { handleUnknownCommand } from '@/features/basic/help.js'
import { ReplySafety } from '@/nostr/reply-safety.js'
import type { Logger } from '@/ports/logger.js'
import type { Publisher } from '@/ports/publisher.js'
import type { RelayClient } from '@/ports/relay-client.js'

export interface SubscriptionDependencies {
  relay: RelayClient
  publisher: Publisher
  commands: readonly CommandDefinition[]
  state: BotState
  clock: Clock
  random: RandomSource
  logger: Logger
  botPublicKey: string
  startedAtUnixTime: number
  requestShutdown(): void
}

export const SUBSCRIPTION_EVENT_KINDS = [1, 42] as const
export const SUBSCRIPTION_MAXIMUM_EVENT_AGE_SECONDS = 60

export interface SubscriptionFilters {
  nameResponses: readonly Filter[]
  commands: readonly Filter[]
}

export function createSubscriptionFilters(
  botPublicKey: string,
  since: number
): SubscriptionFilters {
  return {
    nameResponses: [{ kinds: [...SUBSCRIPTION_EVENT_KINDS], since }],
    commands: [{ kinds: [...SUBSCRIPTION_EVENT_KINDS], '#p': [botPublicKey], since }],
  }
}

export function registerSubscriptions(dependencies: SubscriptionDependencies): void {
  const filters = createSubscriptionFilters(
    dependencies.botPublicKey,
    dependencies.clock.unixTime()
  )
  registerNameResponseSubscription(dependencies, filters.nameResponses)
  registerCommandSubscription(dependencies, filters.commands)
}

function registerNameResponseSubscription(
  dependencies: SubscriptionDependencies,
  filters: readonly Filter[]
): void {
  dependencies.relay.subscribe(filters, {
    onEvent: async (event) => {
      try {
        if (event.pubkey === dependencies.botPublicKey) {
          return
        }
        if (
          event.created_at <
          dependencies.clock.unixTime() - SUBSCRIPTION_MAXIMUM_EVENT_AGE_SECONDS
        ) {
          return
        }

        const elapsed = dependencies.clock.unixTime() - dependencies.state.system.responseTimer
        if (elapsed < 30) {
          return
        }

        let responded = false
        if (/^(823|823chan|やぶみちゃん|やぶみん)$/i.test(event.content)) {
          await dependencies.publisher.post('👋', event)
          responded = true
        } else if (/(ヤッブミーン|ﾔｯﾌﾞﾐｰﾝ|やっぶみーん)/i.test(event.content)) {
          const shouldReply = /(ヤッブミーン|ﾔｯﾌﾞﾐｰﾝ|やっぶみーん)(!|！)/i.test(event.content)
          if (shouldReply) {
            await dependencies.publisher.reply('＼ﾊｰｲ!🙌／', event)
          } else {
            await dependencies.publisher.post('＼ﾊｰｲ!🙌／', event)
          }
          responded = true
        }

        if (responded) {
          dependencies.state.system.responseTimer = dependencies.clock.unixTime()
        }
      } catch (error) {
        dependencies.logger.error('名前応答の処理に失敗しました', error)
      }
    },
  })
}

function registerCommandSubscription(
  dependencies: SubscriptionDependencies,
  filters: readonly Filter[]
): void {
  const replySafety = new ReplySafety(dependencies.clock)
  let readyAnnouncementStarted = false

  dependencies.relay.subscribe(filters, {
    onEvent: async (event) => {
      await handleCommandEvent(event, dependencies, replySafety)
    },
    onEndOfStoredEvents: async () => {
      if (readyAnnouncementStarted) {
        return
      }
      readyAnnouncementStarted = true
      try {
        const duration = dependencies.clock.unixTime() - dependencies.startedAtUnixTime
        await dependencies.publisher.post(`準備完了！\nduration: ${duration}sec.`)
      } catch (error) {
        dependencies.logger.error('準備完了messageのpublishに失敗しました', error)
      }
    },
  })
}

async function handleCommandEvent(
  event: Event,
  dependencies: SubscriptionDependencies,
  replySafety: ReplySafety
): Promise<void> {
  try {
    dependencies.logger.info('command eventを受信しました', {
      eventId: event.id,
      content: event.content,
    })
    if (!replySafety.canReply(event)) {
      return
    }

    const user = dependencies.state.users.get(event.pubkey) ?? createDefaultUserState()
    let shutdownRequested = false
    const outcome = await dispatchCommands(dependencies.commands, {
      event,
      system: dependencies.state.system,
      user,
      clock: dependencies.clock,
      random: dependencies.random,
      reply: (content) => dependencies.publisher.reply(content, event),
      react: (content) => dependencies.publisher.reaction(content, event),
      requestShutdown: () => {
        shutdownRequested = true
      },
    })

    if (outcome === 'skipped') {
      await handleUnknownCommand({
        event,
        system: dependencies.state.system,
        user,
        clock: dependencies.clock,
        random: dependencies.random,
        reply: (content) => dependencies.publisher.reply(content, event),
        react: (content) => dependencies.publisher.reaction(content, event),
        requestShutdown: () => {
          shutdownRequested = true
        },
      })
    }
    dependencies.state.users.set(event.pubkey, user)
    if (shutdownRequested) {
      dependencies.requestShutdown()
    }
  } catch (error) {
    dependencies.logger.error('command eventの処理に失敗しました', error)
  }
}
