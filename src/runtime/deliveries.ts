import { addMonths, fromUnixTime } from 'date-fns'

import { toInactiveLine, toInactiveText } from '@/core/plain-text.js'
import type { BotState, NoteReference, RepeatingReminder } from '@/core/state.js'
import { nextOccurrence, SILENT_MONTHS } from '@/features/reminder/repeat.js'
import { formatReminderTime } from '@/features/reminder/time.js'
import type { RelayStatus } from '@/ports/relay-client.js'

/** 時刻が来たお知らせ1つ。 */
export interface Delivery {
  source: NoteReference
  at: number
  message: string
  /** 送る直前に、まだ残っているかを確かめる。 */
  isPending(): boolean
  /** 送り終えたか、あきらめたときに、stateを進める。保存は呼んだ側で行う。 */
  finish(now: Date, delivered: boolean): void
}

/** 次の日時からこの間に確かめたときだけ、お話がなかったとみなす。 */
const ENDING_WINDOW_MS = 10 * 60 * 1_000

/** 登録した人が、長くbotに話しかけていないか。 */
function isSilent({ users }: BotState, { eventPubkey }: RepeatingReminder, now: number): boolean {
  const lastTalkAt = users.get(eventPubkey)?.person?.lastTalkAt ?? 0
  return addMonths(fromUnixTime(lastTalkAt), SILENT_MONTHS).getTime() <= now
}

/**
 * 最後と伝えたくり返しは、次の日時が来てもお話がなければ、送らずに終える。
 * 伝えたときには終えないので、その間に話しかけられても、伝えた文と食い違わない。
 * 伝える前からずっとつながっていなければ、話しかけられていても分からないので、もう一度伝える。
 */
export function endSilentRepeats(
  state: BotState,
  now: number,
  { state: connection, connectedAt }: Pick<RelayStatus, 'state' | 'connectedAt'>
): boolean {
  const { repeats } = state.system
  if (connection !== 'connected' || connectedAt === null) return false
  const kept = repeats.filter(
    (repeat) =>
      !(
        repeat.endingNotifiedAt !== undefined &&
        connectedAt <= repeat.endingNotifiedAt &&
        repeat.nextAt <= now &&
        now - repeat.nextAt < ENDING_WINDOW_MS &&
        isSilent(state, repeat, now)
      )
  )
  if (kept.length === repeats.length) return false
  state.system.repeats = kept
  return true
}

/** リマインダ、todoの時刻、くり返しのリマインダのうち、時刻が来たものを集める。 */
export function collectDeliveries(state: BotState, now: number): Delivery[] {
  const { system } = state
  const reminders = system.reminderList
    .filter(({ remindAt }) => remindAt <= now)
    .map(
      (reminder): Delivery => ({
        source: reminder,
        at: reminder.remindAt,
        message: withBell(reminder.content),
        isPending: () => system.reminderList.includes(reminder),
        finish: () => {
          system.reminderList = system.reminderList.filter((other) => other !== reminder)
        },
      })
    )

  const entries = system.entries.flatMap((entry): Delivery[] =>
    entry.dueAt === undefined || entry.reminded || entry.dueAt > now
      ? []
      : [
          {
            source: entry,
            at: entry.dueAt,
            message:
              withBell(
                `todo ${entry.number}番「${toInactiveLine(entry.content, 200)}」の時間です！`
              ) + `\n終わったら「todo ${entry.number} できた」と送ってください！`,
            isPending: () => system.entries.includes(entry),
            finish: () => {
              system.entries = system.entries.map((other) =>
                other === entry ? { ...entry, reminded: true } : other
              )
            },
          },
        ]
  )

  const repeats = system.repeats
    .filter(({ nextAt }) => nextAt <= now)
    .map((repeat): Delivery => {
      const endsNext = isSilent(state, repeat, now)
      const next = nextOccurrence(repeat, new Date(now))
      return {
        source: repeat,
        at: repeat.nextAt,
        message:
          withBell(toInactiveText(repeat.content)) +
          (endsNext
            ? `\n${SILENT_MONTHS}か月お話がなかったので、このくり返しはこれで最後にします！` +
              `続けるときは、次の ${formatReminderTime(next)} までに、わたしに何か話しかけてください！`
            : ''),
        isPending: () => system.repeats.includes(repeat),
        finish: (finishedAt, delivered) => {
          // 止まっていた間の分は、まとめて1回にする
          const following: RepeatingReminder = {
            ...repeat,
            nextAt: nextOccurrence(repeat, finishedAt).getTime(),
            endingNotifiedAt: endsNext && delivered ? now : undefined,
          }
          system.repeats = system.repeats.map((other) => (other === repeat ? following : other))
        },
      }
    })

  return [...reminders, ...entries, ...repeats]
}

function withBell(content: string): string {
  return content.length === 0 ? '((🔔))' : `((🔔)) ${content}`
}
