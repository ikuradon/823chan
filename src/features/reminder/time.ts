import * as chrono from 'chrono-node'
import { format } from 'date-fns'

import { toHalfWidth, withoutCalls, withoutPeople } from '@/core/note-text.js'
import {
  continuesTime,
  readTimePhrase,
  resolveTimePhrase,
  type TimeReading,
} from '@/features/reminder/japanese-time.js'
import {
  readRepeatPhrase,
  type RepeatReading,
  resolveRepeatPhrase,
  startsWithRepeat,
} from '@/features/reminder/repeat.js'

/** 英語の日時を読む範囲の文字数。 */
const MAX_DATE_TEXT_LENGTH = 500
const UNREADABLE =
  'いつなのか読み取れませんでした…\n' +
  '「remind 明日の7時!!!ゴミ出し」や「remind 10分後 ラーメン」のように書いてください！'
const UNREADABLE_REPEAT =
  'くり返す日が読み取れませんでした…\n' +
  '毎日、平日、毎週月曜、毎月10日、毎月末が使えます！ 例: remind 毎週月曜の8時 ゴミ出し'
const NEEDS_DAY =
  '日にちが分かりませんでした…\n「remind 来週の月曜 9時」や「remind 1月10日 9時」のように書いてください！'

export interface ReminderRequest {
  reading: TimeReading | RepeatReading
  content: string
}

const ENGLISH_TIME =
  /(?<![a-z])(?:a\.?m|p\.?m|at|on|in|next|this|today|tonight|tomorrow|noon|midnight|morning|afternoon|evening|night|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])/i

/** 「<日時>!!!<文>」か「<日時> <文>」を読む。日時を確かに読めたときだけ `ok` にする。 */
export function readReminderRequest(command: string, now: Date): ReminderRequest {
  const separator = /!!!|！！！/.exec(command)
  const written = separator === null ? undefined : command.slice(separator.index + 3).trim()
  const timeText = withoutCalls(
    separator === null ? command : withoutPeople(command.slice(0, separator.index))
  )
    .replace(/^me\s+/i, '')
    .trim()

  if (startsWithRepeat(timeText)) {
    const repeat = readRepeatPhrase(timeText)
    if (repeat === undefined || (written !== undefined && repeat.text !== '')) {
      return { reading: { status: 'unclear', hint: UNREADABLE_REPEAT }, content: '' }
    }
    return { reading: resolveRepeatPhrase(repeat), content: written ?? contentOf(repeat.text) }
  }

  const halfWidth = toHalfWidth(timeText)
  // 先頭から日本語の前まで
  const english = /^[\x20-\x7e]*/.exec(halfWidth.slice(0, MAX_DATE_TEXT_LENGTH))![0].trim()
  const isEnglish = english === halfWidth ? /[a-z]/i.test(english) : ENGLISH_TIME.test(english)
  const phrase = isEnglish ? undefined : readTimePhrase(timeText)
  if (phrase?.deadline === false && (written === undefined || phrase.text === '')) {
    return { reading: resolveTimePhrase(phrase, now), content: written ?? contentOf(phrase.text) }
  }
  const rest = halfWidth.slice(english.length)
  // 英語のあとに日本語の日時が続くときは、英語だけを読むことはしない
  const reading =
    (isEnglish || rest === '') && !continuesTime(rest) ? readEnglish(english, now) : undefined
  return { reading: reading ?? unreadable(halfWidth), content: written ?? '' }
}

/** 残りが言及だけなら、botへの呼びかけとみなす。 */
function contentOf(text: string): string {
  return withoutPeople(text) === '' ? '' : text
}

function readEnglish(text: string, now: Date): TimeReading | undefined {
  const at =
    chrono.parseDate(text, { instant: now }, { forwardDate: true }) ??
    chrono.parseDate(`next ${text}`, { instant: now }, { forwardDate: true })
  return at === null ? undefined : { status: at > now ? 'ok' : 'past', at }
}

function unreadable(text: string): TimeReading {
  return {
    status: 'unclear',
    hint: /^(?:再?来週|今?週末|再?来月|来年)/.test(text) ? NEEDS_DAY : UNREADABLE,
  }
}

/** 「2026-12-31(木) 07:00」。 */
export function formatReminderTime(date: Date): string {
  return `${format(date, 'yyyy-MM-dd')}(${'日月火水木金土'[date.getDay()]}) ${format(date, 'HH:mm')}`
}
