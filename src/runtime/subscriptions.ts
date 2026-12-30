import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import type { Clock } from '@/core/clock.js'
import type { CommandContext, CommandDefinition } from '@/core/command.js'
import { dispatchCommands } from '@/core/dispatcher.js'
import type { RandomSource } from '@/core/random.js'
import { type BotState, createDefaultUserState, type Reminder } from '@/core/state.js'
import { handleUnknownCommand } from '@/features/basic/help.js'
import { ReplySafety } from '@/nostr/reply-safety.js'
import type { Logger } from '@/ports/logger.js'
import type { Publisher } from '@/ports/publisher.js'
import type { RelayClient, RelaySubscription } from '@/ports/relay-client.js'
import { claimEvent, isAnswerableTime, isHandled } from '@/runtime/handled-events.js'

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
  saveState(): void
}

export const SUBSCRIPTION_EVENT_KINDS = [1, 42] as const
export const DEFAULT_SUBSCRIPTION_DRAIN_TIMEOUT_MS = 10_000
const DELETION_IDS_PER_SUBSCRIPTION = 500

export interface SubscriptionDrainResult {
  /** timeoutまでに終わらなかったhandlerの数 */
  timedOutHandlers: number
}

export interface RegisteredSubscriptions {
  /** 新しいeventの受付を止め、実行中のhandlerを上限付きで待つ。 */
  stop(timeoutMs?: number): Promise<SubscriptionDrainResult>
}

export interface SubscriptionFilters {
  nameResponses: readonly Filter[]
  commands: readonly Filter[]
  /** 削除の依頼（kind 5）。要素ごとに別の購読にする。 */
  deletions: readonly (readonly Filter[])[]
}

export function createSubscriptionFilters(
  botPublicKey: string,
  since: number,
  reminders: readonly Pick<Reminder, 'eventId'>[] = []
): SubscriptionFilters {
  const reminderIds = [...new Set(reminders.map(({ eventId }) => eventId))]
  const deletions: Filter[][] = [[{ kinds: [5], since }]]
  // 停止していた間の削除も拾う。1つの購読が大きくなりすぎないよう分ける
  for (let start = 0; start < reminderIds.length; start += DELETION_IDS_PER_SUBSCRIPTION) {
    deletions.push([
      { kinds: [5], '#e': reminderIds.slice(start, start + DELETION_IDS_PER_SUBSCRIPTION) },
    ])
  }
  return {
    deletions,
    nameResponses: [{ kinds: [...SUBSCRIPTION_EVENT_KINDS], since }],
    commands: [{ kinds: [...SUBSCRIPTION_EVENT_KINDS], '#p': [botPublicKey], since }],
  }
}

export function registerSubscriptions(
  dependencies: SubscriptionDependencies
): RegisteredSubscriptions {
  const filters = createSubscriptionFilters(
    dependencies.botPublicKey,
    dependencies.clock.unixTime(),
    dependencies.state.system.reminderList
  )
  const tracker = new HandlerTracker()
  const subscriptions = [
    registerNameResponseSubscription(dependencies, filters.nameResponses, tracker),
    registerCommandSubscription(dependencies, filters.commands, tracker),
    ...registerDeletionSubscriptions(dependencies, filters.deletions, tracker),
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
    const { system } = dependencies.state
    const now = dependencies.clock.unixTime()
    if (!isAnswerableTime(event.created_at, now) || now - system.responseTimer < 30) {
      return
    }

    let respond: () => Promise<void>
    if (/^(823|823chan|やぶみちゃん|やぶみん)$/i.test(event.content)) {
      respond = () => dependencies.publisher.post('👋', event)
    } else if (/(ヤッブミーン|ﾔｯﾌﾞﾐｰﾝ|やっぶみーん)/i.test(event.content)) {
      const shouldReply = /(ヤッブミーン|ﾔｯﾌﾞﾐｰﾝ|やっぶみーん)(!|！)/i.test(event.content)
      respond = () =>
        shouldReply
          ? dependencies.publisher.reply('＼ﾊｰｲ!🙌／', event)
          : dependencies.publisher.post('＼ﾊｰｲ!🙌／', event)
    } else {
      return
    }
    if (!claimEvent(system, `name:${event.id}`, event, now)) {
      return
    }

    // 投稿の応答を待つ間に次の呼びかけが来ても、続けては答えない
    const previousTimer = system.responseTimer
    system.responseTimer = now
    try {
      await respond()
    } catch (error) {
      if (system.responseTimer === now) system.responseTimer = previousTimer
      throw error
    }
  } catch (error) {
    dependencies.logger.error('名前応答の処理に失敗しました', error)
  }
}

/** リマインダの元のnoteを本人が削除したら、その予定も取り除く。 */
function registerDeletionSubscriptions(
  dependencies: SubscriptionDependencies,
  subscriptions: SubscriptionFilters['deletions'],
  tracker: HandlerTracker
): RelaySubscription[] {
  return subscriptions.map((filters) =>
    dependencies.relay.subscribe(filters, {
      onEvent: (event) => tracker.run(async () => removeDeletedReminders(event, dependencies)),
    })
  )
}

function removeDeletedReminders(event: Event, dependencies: SubscriptionDependencies): void {
  const { system } = dependencies.state
  const deletedIds = new Set(event.tags.filter(([name]) => name === 'e').map(([, id]) => id))
  const remaining = system.reminderList.filter(
    ({ eventId, eventPubkey }) => eventPubkey !== event.pubkey || !deletedIds.has(eventId)
  )
  if (event.kind !== 5 || remaining.length === system.reminderList.length) {
    return
  }
  system.reminderList = remaining
  try {
    dependencies.saveState()
  } catch (error) {
    // 次の定期保存で保存される
    dependencies.logger.error('reminderの削除を保存できませんでした', error)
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
    if (event.pubkey === dependencies.botPublicKey) {
      return
    }
    dependencies.logger.info('command eventを受信しました', { eventId: event.id })
    const now = dependencies.clock.unixTime()
    if (
      !isAnswerableTime(event.created_at, now) ||
      isHandled(dependencies.state.system, event.id) ||
      !replySafety.canReply(event)
    ) {
      return
    }
    claimEvent(dependencies.state.system, event.id, event, now)

    const user = dependencies.state.users.get(event.pubkey) ?? createDefaultUserState()
    // 答えている間に同じ人から次のeventが来ても、同じstateを使う
    dependencies.state.users.set(event.pubkey, user)
    let shutdownRequested = false
    const context: CommandContext = {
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
      saveState: () => dependencies.saveState(),
    }
    if ((await dispatchCommands(dependencies.commands, context)) === 'skipped') {
      await handleUnknownCommand(context)
    }
    if (shutdownRequested) {
      dependencies.requestShutdown()
    }
  } catch (error) {
    dependencies.logger.error('command eventの処理に失敗しました', error)
  }
}
