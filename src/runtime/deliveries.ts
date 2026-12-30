import { addMonths, fromUnixTime } from 'date-fns'

import { toInactiveLine, toInactiveText } from '@/core/plain-text.js'
import type { BotState, NoteReference } from '@/core/state.js'
import { nextOccurrence, SILENT_MONTHS } from '@/features/reminder/repeat.js'

/** 時刻が来たお知らせ1つ。 */
export interface Delivery {
  source: NoteReference
  at: number
  message: string
  /** 送る直前に、まだ残っているかを確かめる。 */
  isPending(): boolean
  /** 送り終えたか、あきらめたときに、stateを進める。保存は呼んだ側で行う。 */
  finish(now: Date): void
}

/** リマインダ、todoの時刻、くり返しのリマインダのうち、時刻が来たものを集める。 */
export function collectDeliveries({ system, users }: BotState, now: number): Delivery[] {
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
      const lastTalkAt = users.get(repeat.eventPubkey)?.person?.lastTalkAt ?? 0
      const isLast = addMonths(fromUnixTime(lastTalkAt), SILENT_MONTHS).getTime() <= now
      return {
        source: repeat,
        at: repeat.nextAt,
        message:
          withBell(toInactiveText(repeat.content)) +
          (isLast
            ? `\n${SILENT_MONTHS}か月お話がなかったので、このくり返しはこれで最後にします！続けるときは、もう一度登録してください！`
            : ''),
        isPending: () => system.repeats.includes(repeat),
        finish: (finishedAt) => {
          // 止まっていた間の分は、まとめて1回にする
          const next = { ...repeat, nextAt: nextOccurrence(repeat, finishedAt).getTime() }
          system.repeats = system.repeats.flatMap((other) =>
            other !== repeat ? [other] : isLast ? [] : [next]
          )
        },
      }
    })

  return [...reminders, ...entries, ...repeats]
}

function withBell(content: string): string {
  return content.length === 0 ? '((🔔))' : `((🔔)) ${content}`
}
