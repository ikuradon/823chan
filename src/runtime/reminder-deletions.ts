import type { Event } from 'nostr-tools/core'

import type { Clock } from '@/core/clock.js'
import type { BotState } from '@/core/state.js'
import type { Logger } from '@/ports/logger.js'
import type { RelayClient, RelaySubscription } from '@/ports/relay-client.js'

/** 1つの購読が大きくなりすぎないように分ける数。 */
const IDS_PER_SUBSCRIPTION = 500
/** 接続してからこの時間がたてば、削除の履歴を読み終えていなくても配信する。 */
const HISTORY_TIMEOUT_MS = 30_000

export interface ReminderDeletionDependencies {
  relay: RelayClient
  state: BotState
  clock: Clock
  logger: Logger
  saveState(): void
}

/** handlerを動かす。終了処理が始まったあとは動かさない。 */
type Run = (handler: () => Promise<void>) => Promise<void>

/**
 * リマインダの元のnoteを本人が削除（kind 5）したら、その予定も取り除く。
 *
 * 接続するたびに、そのとき残っている予定について削除の履歴を読み直す。
 * 読み終わるまでは `isReady` がfalseになり、配信を待たせる。読み終えた購読は、
 * 日時が前の削除があとから届いても受け取れるように、次に読み直すまで開いておく。
 */
export class ReminderDeletions {
  private historySubscriptions: RelaySubscription[] = []
  /** 履歴を読み終えた接続の `connectedAt`。 */
  private checkedConnection: number | null = null

  constructor(private readonly dependencies: ReminderDeletionDependencies) {}

  isReady(): boolean {
    const { state, connectedAt } = this.dependencies.relay.getStatus()
    if (state !== 'connected' || connectedAt === null) {
      return false
    }
    return (
      this.checkedConnection === connectedAt ||
      this.dependencies.clock.now().getTime() - connectedAt >= HISTORY_TIMEOUT_MS
    )
  }

  subscribe(since: number, run: Run): RelaySubscription {
    const live = this.dependencies.relay.subscribe([{ kinds: [5], since }], {
      onEvent: (event) => run(async () => this.removeReminders(event)),
      // EOSEは接続するたびに届く
      onEndOfStoredEvents: () => run(async () => this.readHistory(run)),
    })
    return {
      close: () => {
        live.close()
        this.closeHistory()
      },
    }
  }

  private readHistory(run: Run): void {
    const { relay, state } = this.dependencies
    this.closeHistory()
    const { connectedAt } = relay.getStatus()
    const ids = [...new Set(state.system.reminderList.map(({ eventId }) => eventId))]
    const chunks: string[][] = []
    for (let start = 0; start < ids.length; start += IDS_PER_SUBSCRIPTION) {
      chunks.push(ids.slice(start, start + IDS_PER_SUBSCRIPTION))
    }
    if (chunks.length === 0) {
      this.checkedConnection = connectedAt
      return
    }

    const unread = new Set(chunks)
    this.historySubscriptions = chunks.map((chunk) =>
      relay.subscribe(
        [{ kinds: [5], '#e': chunk }],
        {
          onEvent: (event) => run(async () => this.removeReminders(event)),
          onEndOfStoredEvents: () =>
            run(async () => {
              unread.delete(chunk)
              if (unread.size === 0 && this.checkedConnection !== connectedAt) {
                this.reportSlowHistory(connectedAt)
                this.checkedConnection = connectedAt
              }
            }),
        },
        { fullHistory: true, endOfStoredEventsTimeoutMs: HISTORY_TIMEOUT_MS }
      )
    )
  }

  /** 期限で終わったときも読み終わりの知らせが届くので、かかった時間で見分ける。 */
  private reportSlowHistory(connectedAt: number | null): void {
    const { clock, logger } = this.dependencies
    if (connectedAt !== null && clock.now().getTime() - connectedAt >= HISTORY_TIMEOUT_MS) {
      logger.info('削除の履歴を30秒で読み終えられなかったため、待たずにreminderを配信します')
    }
  }

  private closeHistory(): void {
    for (const subscription of this.historySubscriptions.splice(0)) {
      subscription.close()
    }
  }

  private removeReminders(event: Event): void {
    const { logger, saveState, state } = this.dependencies
    const deletedIds = new Set(event.tags.filter(([name]) => name === 'e').map(([, id]) => id))
    const remaining = state.system.reminderList.filter(
      ({ eventId, eventPubkey }) => eventPubkey !== event.pubkey || !deletedIds.has(eventId)
    )
    if (event.kind !== 5 || remaining.length === state.system.reminderList.length) {
      return
    }
    state.system.reminderList = remaining
    try {
      saveState()
    } catch (error) {
      // 次の定期保存で保存される
      logger.error('reminderの削除を保存できませんでした', error)
    }
  }
}
