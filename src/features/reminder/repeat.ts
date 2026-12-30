import { addDays, addMonths, getDaysInMonth, startOfMonth } from 'date-fns'

import { toHalfWidth } from '@/core/note-text.js'
import type { RepeatRule } from '@/core/state.js'
import {
  askHalf,
  type ClockPhrase,
  DEFAULT_HOUR,
  noSuchDate,
  NUMBER,
  PERIODS,
  readClock,
  readTail,
  resolveHour,
  toNumber,
  type UnclearReading,
  unclearTime,
  WEEKDAYS,
} from '@/features/reminder/japanese-time.js'

/** これだけの間botに話しかけなければ、くり返しを終える。 */
export const SILENT_MONTHS = 3

const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const WORKDAYS = [1, 2, 3, 4, 5]

export interface RepeatTime {
  rule: RepeatRule
  hour: number
  minute: number
}

export type RepeatReading = ({ status: 'repeat' } & RepeatTime) | UnclearReading

export interface RepeatPhrase {
  rule: RepeatRule
  clock?: ClockPhrase
  text: string
  asked: boolean
}

const DAY = `[${WEEKDAYS}]`
/** 「月曜と木曜」「月・木」「月水金」。「月曜 火の元」の「火」は読まない。 */
const WEEKLY = new RegExp(
  `^毎週の?\\s?(${DAY}曜日?(?:[・、,と]?${DAY}曜日?){0,6}|${DAY}(?:[・、,と]?${DAY}){0,6}(?:曜日?)?)` +
    `(?=$|[\\s、,の\\d〇一二三四五六七八九十]|に|${PERIODS})`
)
const MONTHLY = new RegExp(`^毎月の?\\s?(?:(${NUMBER})日|(?:月末|末日?|最終日))`)

/** 「毎朝」「毎晩」と一緒に書いてもよい言葉。 */
const SAME_HALF: Readonly<Record<string, RegExp>> = {
  朝: /^(?:午前|早朝|明け方|朝)$/,
  晩: /^(?:午後|夜|晩|夜中|真夜中|深夜)$/,
  夜: /^(?:午後|夜|晩|夜中|真夜中|深夜)$/,
}
/**
 * 「平日のみ」「月曜は除いて」「と 木曜の8時」。くり返す日の続きなので、知らせる文とは決めない。
 * 「水曜休みの店」「平日限定の弁当」のように、名前の一部になっているものは文とみなす。
 */
const LIMITS = new RegExp(
  `(?:平日|土日|週末|祝日|休日|${DAY}曜日?|${NUMBER}日)[はを]?\\s?` +
    '(?:以外の日|(?:のみ|だけ|以外|除[くいき外]|抜き|抜かし|飛ばし|お?休み|なし|不要|いらない)(?![の\\p{sc=Han}\\p{sc=Katakana}]))' +
    `|^(?:と|や|&|\\+|・)(?:\\s|\\d|${DAY}曜|毎|平日)`,
  'u'
)

export function startsWithRepeat(text: string): boolean {
  return /^\s*(?:毎|平日|隔週)/.test(text)
}

/** 「毎週月曜の8時 ゴミ出し」のような文を、先頭から読む。確かに読めなければundefined。 */
export function readRepeatPhrase(source: string): RepeatPhrase | undefined {
  if (!startsWithRepeat(source)) return undefined
  const text = toHalfWidth(source)
  const start = text.length - text.trimStart().length
  const head = readRule(text.slice(start, start + 60))
  if (head === undefined) return undefined

  const position = start + head.length
  const clocked = readClock(source, text, position)
  const tail = clocked ?? readTail(source, text, position, 'day')
  if (tail === undefined || tail.deadline || LIMITS.test(toHalfWidth(tail.text))) return undefined
  // 「毎朝晩」「毎朝 夕方」は、どちらかだけにしない
  const period = clocked?.clock.period
  if (period !== undefined && head.period !== undefined) {
    if (!SAME_HALF[head.period]!.test(period)) return undefined
  }
  const clock =
    clocked === undefined
      ? head.period === undefined
        ? undefined
        : { period: head.period, minute: 0 }
      : {
          ...clocked.clock,
          ...(clocked.clock.period ? {} : head.period && { period: head.period }),
        }
  return {
    rule: head.rule,
    ...(clock === undefined ? {} : { clock }),
    text: tail.text,
    asked: tail.asked,
  }
}

function readRule(text: string): { rule: RepeatRule; length: number; period?: string } | undefined {
  let match = /^毎(?:日|(朝|晩|夜))/.exec(text)
  if (match !== null) {
    return {
      rule: { weekdays: EVERY_DAY },
      length: match[0].length,
      ...(match[1] === undefined ? {} : { period: match[1] }),
    }
  }
  match = /^(?:毎週の?\s?)?平日/.exec(text)
  if (match !== null) return { rule: { weekdays: WORKDAYS }, length: match[0].length }

  match = WEEKLY.exec(text)
  if (match !== null) {
    // 「曜日」の「日」は、日曜のことではない
    const days = match[1]!.replace(/曜日(?!曜)/g, '曜').replace(/[^日月火水木金土]/g, '')
    const weekdays = [...new Set([...days].map((day) => WEEKDAYS.indexOf(day)))].sort()
    return { rule: { weekdays }, length: match[0].length }
  }
  match = MONTHLY.exec(text)
  if (match !== null) {
    return {
      rule: { monthDay: match[1] === undefined ? 31 : toNumber(match[1]) },
      length: match[0].length,
    }
  }
  return undefined
}

/** 時刻がなければ9時。午前か午後か分からない1時から5時は、聞き返す。 */
export function resolveRepeatPhrase({ rule, clock }: RepeatPhrase): RepeatReading {
  if (rule.monthDay !== undefined && !(rule.monthDay >= 1 && rule.monthDay <= 31)) {
    return { status: 'unclear', ...noSuchDate() }
  }
  if (clock === undefined) return { status: 'repeat', rule, hour: DEFAULT_HOUR, minute: 0 }
  const time = resolveHour(clock)
  if (time === undefined) return unclearTime()
  if (time.ambiguous && time.hour <= 5) return askHalf(time.hour)
  if (time.hour >= 24 && rule.weekdays?.length !== 7) {
    return {
      status: 'unclear',
      hint: `日付が変わるころなので、どちらの日か分かりませんでした…\n次の日の「午前${time.hour - 24}時」として書いてください！`,
    }
  }
  return { status: 'repeat', rule, hour: time.hour % 24, minute: clock.minute }
}

/** `after` より後で、最初に来る日時。 */
export function nextOccurrence({ rule, hour, minute }: RepeatTime, after: Date): Date {
  const on = (date: Date, day: number) =>
    new Date(date.getFullYear(), date.getMonth(), day, hour, minute)
  const candidates =
    rule.monthDay === undefined
      ? Array.from({ length: 8 }, (_, index) => addDays(after, index))
          .filter((date) => rule.weekdays.includes(date.getDay()))
          .map((date) => on(date, date.getDate()))
      : Array.from({ length: 3 }, (_, index) => addMonths(startOfMonth(after), index)).map((date) =>
          on(date, Math.min(rule.monthDay, getDaysInMonth(date)))
        )
  const next = candidates.find((date) => date > after)
  if (next === undefined) throw new Error('くり返す日がありません')
  return next
}

/** 「毎週月・木曜 08:00」。 */
export function formatRepeat({ rule, hour, minute }: RepeatTime): string {
  const time = [hour, minute].map((value) => String(value).padStart(2, '0')).join(':')
  return `${formatRule(rule)} ${time}`
}

function formatRule(rule: RepeatRule): string {
  if (rule.monthDay !== undefined) {
    if (rule.monthDay === 31) return '毎月末'
    return `毎月${rule.monthDay}日${rule.monthDay > 28 ? '(ない月は末日)' : ''}`
  }
  if (rule.weekdays.length === 7) return '毎日'
  if (rule.weekdays.join() === WORKDAYS.join()) return '平日'
  return `毎週${rule.weekdays.map((day) => WEEKDAYS[day]).join('・')}曜`
}
