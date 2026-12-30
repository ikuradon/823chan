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
import type { RelayClient, RelaySubscription } from '@/ports/relay-client.js'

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
export const DEFAULT_SUBSCRIPTION_DRAIN_TIMEOUT_MS = 10_000

export interface SubscriptionDrainResult {
  /** timeoutまでに終わらなかったhandlerの数 */
  timedOutHandlers: number
}

export interface RegisteredSubscriptions {
  /** 新しいeventの受付を止め、実行中のhandlerを上限付きで待つ。 */
  stop(timeoutMs?: number): Promise<SubscriptionDrainResult>
}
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

export function registerSubscriptions(
  dependencies: SubscriptionDependencies
): RegisteredSubscriptions {
  const filters = createSubscriptionFilters(
    dependencies.botPublicKey,
    dependencies.clock.unixTime()
  )
  const tracker = new HandlerTracker()
  const subscriptions = [
    registerNameResponseSubscription(dependencies, filters.nameResponses, tracker),
    registerCommandSubscription(dependencies, filters.commands, tracker),
  ]
  let stopPromise: Promise<SubscriptionDrainResult> | undefined
  return {
    stop(timeoutMs = DEFAULT_SUBSCRIPTION_DRAIN_TIMEOUT_MS) {
      stopPromise ??= (async () => {
        tracker.stopAccepting()
        for (const subscription of subscriptions) {
          subscription.close()
        }
        return { timedOutHandlers: await tracker.drain(timeoutMs) }
      })()
      return stopPromise
    },
  }
}

class HandlerTracker {
  private accepting = true
  private readonly inFlight = new Set<Promise<void>>()

  run(handler: () => Promise<void>): Promise<void> {
    if (!this.accepting) {
      return Promise.resolve()
    }
    const execution = handler().finally(() => {
      this.inFlight.delete(execution)
    })
    this.inFlight.add(execution)
    return execution
  }

  stopAccepting(): void {
    this.accepting = false
  }

  async drain(timeoutMs: number): Promise<number> {
    if (this.inFlight.size === 0) {
      return 0
    }
    let timeout: ReturnType<typeof setTimeout> | undefined
    const drained = Promise.allSettled([...this.inFlight]).then(() => 'drained' as const)
    const timedOut = new Promise<'timed-out'>((resolve) => {
      timeout = setTimeout(
        () => resolve('timed-out'),
        Number.isFinite(timeoutMs) && timeoutMs >= 0
          ? timeoutMs
          : DEFAULT_SUBSCRIPTION_DRAIN_TIMEOUT_MS
      )
    })
    const outcome = await Promise.race([drained, timedOut])
    clearTimeout(timeout)
    return outcome === 'drained' ? 0 : this.inFlight.size
  }
}

function registerNameResponseSubscription(
  dependencies: SubscriptionDependencies,
  filters: readonly Filter[],
  tracker: HandlerTracker
): RelaySubscription {
  return dependencies.relay.subscribe(filters, {
    onEvent: (event) => tracker.run(() => respondToName(event, dependencies)),
  })
}

async function respondToName(event: Event, dependencies: SubscriptionDependencies): Promise<void> {
  try {
    if (event.pubkey === dependencies.botPublicKey) {
      return
    }
    if (event.created_at < dependencies.clock.unixTime() - SUBSCRIPTION_MAXIMUM_EVENT_AGE_SECONDS) {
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
}

function registerCommandSubscription(
  dependencies: SubscriptionDependencies,
  filters: readonly Filter[],
  tracker: HandlerTracker
): RelaySubscription {
  const replySafety = new ReplySafety(dependencies.clock)
  let readyAnnouncementStarted = false

  return dependencies.relay.subscribe(filters, {
    onEvent: (event) => tracker.run(() => handleCommandEvent(event, dependencies, replySafety)),
    onEndOfStoredEvents: () =>
      tracker.run(async () => {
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
      }),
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
    // 答えている間に同じ人から次のeventが来ても、同じstateを使う
    dependencies.state.users.set(event.pubkey, user)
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
    if (shutdownRequested) {
      dependencies.requestShutdown()
    }
  } catch (error) {
    dependencies.logger.error('command eventの処理に失敗しました', error)
  }
}
