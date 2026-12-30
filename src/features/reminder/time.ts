import * as chrono from 'chrono-node'
import { format } from 'date-fns'

import { toHalfWidth, withoutPeople } from '@/core/note-text.js'
import {
  readTimePhrase,
  resolveTimePhrase,
  type TimeReading,
} from '@/features/reminder/japanese-time.js'

/** 英語の日時を読む範囲の文字数。 */
const MAX_DATE_TEXT_LENGTH = 500
const UNREADABLE =
  'いつなのか読み取れませんでした…\n' +
  '「remind 明日の7時!!!ゴミ出し」や「remind 10分後 ラーメン」のように書いてください！'
const NEEDS_DAY =
  '日にちが分かりませんでした…\n「remind 来週の月曜 9時」や「remind 1月10日 9時」のように書いてください！'

export interface ReminderRequest {
  reading: TimeReading
  content: string
}

/** 「<日時>!!!<文>」か「<日時> <文>」を読む。日時を確かに読めたときだけ `ok` にする。 */
export function readReminderRequest(command: string, now: Date): ReminderRequest {
  const separator = /!!!|！！！/.exec(command)
  const timeText = withoutPeople(
    separator === null ? command : command.slice(0, separator.index)
  ).replace(/^me\s+/i, '')
  const written = separator === null ? undefined : command.slice(separator.index + 3).trim()

  const phrase = readTimePhrase(timeText)
  if (phrase !== undefined && (written === undefined || phrase.text === '')) {
    return { reading: resolveTimePhrase(phrase, now), content: written ?? phrase.text }
  }
  return { reading: readEnglish(timeText, now), content: written ?? '' }
}

function readEnglish(timeText: string, now: Date): TimeReading {
  const text = toHalfWidth(timeText).trim().slice(0, MAX_DATE_TEXT_LENGTH)
  // 日本語の言葉より前だけを読む。「来月10日 9:00」の「9:00」だけを読むことはしない
  const english = /^[\x20-\x7e]*/.exec(text)![0].trim()
  const at =
    english === '' || (english !== text && !/[a-z]/i.test(english))
      ? null
      : (chrono.parseDate(english, { instant: now }, { forwardDate: true }) ??
        chrono.parseDate(`next ${english}`, { instant: now }, { forwardDate: true }))
  if (at === null) {
    return {
      status: 'unclear',
      hint: /^(?:再?来週|今?週末|再?来月|来年)/.test(text) ? NEEDS_DAY : UNREADABLE,
    }
  }
  return { status: at > now ? 'ok' : 'past', at }
}

/** 「2026-12-31(木) 07:00」。 */
export function formatReminderTime(date: Date): string {
  return `${format(date, 'yyyy-MM-dd')}(${'日月火水木金土'[date.getDay()]}) ${format(date, 'HH:mm')}`
}
