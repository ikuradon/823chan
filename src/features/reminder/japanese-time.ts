import {
  addDays,
  addMinutes,
  addMonths,
  addSeconds,
  addYears,
  differenceInCalendarDays,
  endOfMonth,
  isSameDay,
  startOfDay,
  startOfISOWeek,
} from 'date-fns'

import { toHalfWidth } from '@/core/note-text.js'

/** 日時を読む範囲の文字数。 */
const MAX_LENGTH = 500
/** 時刻のない日付（「1月10日」など）に使う時刻。 */
export const DEFAULT_HOUR = 9
/** 年のない日付がこれより前に過ぎていたら、来年のこととして読む。 */
const PASSED_DAYS_FOR_NEXT_YEAR = 90
export const WEEKDAYS = '日月火水木金土'

export type TimeReading = { status: 'ok'; at: Date } | { status: 'past'; at: Date } | UnclearReading

export interface UnclearReading {
  status: 'unclear'
  hint: string
}

type Unit = 'year' | 'month' | 'day' | 'minute' | 'second'

type DayPhrase =
  | { type: 'relative'; days: number; period?: string }
  | { type: 'weekday'; weekday: number; week?: number; following?: boolean }
  | { type: 'date'; month: number; day: number; year?: number; yearsLater?: number; name?: number }
  | { type: 'day-of-month'; day: number; monthsLater?: number; name?: number }
  | { type: 'end-of-month'; monthsLater: number }

export interface ClockPhrase {
  period?: string
  /** 「朝」のように時刻のないものはundefined。 */
  hour?: number
  minute: number
  /** 「7時」のように、午前とも午後とも読める書き方。 */
  twelveHour?: boolean
}

/** 文の形だけを読んだもの。今の時刻は使わない。 */
export interface TimePhrase {
  amounts: readonly { unit: Unit; count: number }[]
  day?: DayPhrase
  clock?: ClockPhrase
  /** 日時のあとに続く文。 */
  text: string
  /** 日時のすぐあとに「に教えて」のように書いてある。 */
  asked: boolean
  /** 日時のすぐあとに「まで」と書いてある。 */
  deadline: boolean
}

type Tail = Pick<TimePhrase, 'text' | 'asked' | 'deadline'>

export const NUMBER = '(?:\\d{1,5}|[〇零一二三四五六七八九十百]{1,5})'
const AMOUNT = new RegExp(
  `^と?\\s?(${NUMBER})\\s?(年|[かヶケカヵ個箇]月|週間|日|時間|分間?|秒間?)(半)?`
)
const HALF_AMOUNT = /^半(年|日)/
const AFTER = /^(?:後|ご(?![とろ])|したら|し?たったら|経ったら)/
export const PERIODS = '午前|午後|早朝|明け方|朝|お?昼|夕方|夜中|真夜中|深夜|未明|夜|晩'
const DAY_WORDS: Readonly<Record<string, { days: number; period?: string }>> = {
  今日: { days: 0 },
  きょう: { days: 0 },
  本日: { days: 0 },
  今朝: { days: 0, period: '朝' },
  今夜: { days: 0, period: '夜' },
  今晩: { days: 0, period: '夜' },
  明日: { days: 1 },
  あした: { days: 1 },
  あす: { days: 1 },
  明朝: { days: 1, period: '朝' },
  明晩: { days: 1, period: '夜' },
  明後日: { days: 2 },
  あさって: { days: 2 },
  明々後日: { days: 3 },
  明明後日: { days: 3 },
  しあさって: { days: 3 },
}
const DAY_WORD = new RegExp(
  `^(${Object.keys(DAY_WORDS)
    .sort((a, b) => b.length - a.length)
    .join('|')})`
)
const WEEKS: Readonly<Record<string, number>> = { 今週: 0, 来週: 1, 再来週: 2 }
const MONTHS: Readonly<Record<string, number>> = { 今月: 0, 来月: 1, 再来月: 2 }
const YEARS: Readonly<Record<string, number>> = { 今年: 0, 来年: 1, 再来年: 2 }
const WEEKDAY = /^(?:(再来週|来週|今週|今度|次)の?\s?)?([日月火水木金土])曜日?/
const WEEKDAY_NOTE = '(?:\\s?\\(([日月火水木金土])(?:曜日?)?\\))?'
const DATE = new RegExp(
  `^(?:(\\d{4})[年/.-]\\s?|(再来年|来年|今年)の?\\s?)?(${NUMBER})(月|/|-)(${NUMBER})日?${WEEKDAY_NOTE}`
)
const DAY_OF_MONTH = new RegExp(
  `^(?:(再来月|来月|今月)の?\\s?)?(${NUMBER})日(?![後間])${WEEKDAY_NOTE}`
)
const END_OF_MONTH = /^(?:(再来月|来月|今月)の?|月)末/

/** 「朝の7時」「朝、7時」のつなぎ。 */
const JOINT = '[の、,に\\s]{0,3}'
const CLOCKS: readonly RegExp[] = [
  // 7時半、午後3時15分、7時30
  new RegExp(`^(${PERIODS})?${JOINT}(${NUMBER})(?:時|じ)\\s?(?:(半)|(?!十分[にな])(${NUMBER})分?)`),
  new RegExp(`^(${PERIODS})?${JOINT}(${NUMBER})(?:時|じ)`),
  new RegExp(`^(${PERIODS})?${JOINT}(\\d{1,2})(:)(\\d{2})(?!:?\\d)`),
  /^()(正午)/,
  new RegExp(`^(${PERIODS})`),
]
/** 時刻のない「朝」などに使う時刻。 */
const PERIOD_HOURS: Readonly<Record<string, number>> = {
  朝: 7,
  昼: 12,
  お昼: 12,
  夕方: 17,
  夜: 20,
  晩: 20,
}

const VERB =
  '(?:教えて|おしえて|(?:お)?知らせ(?:て|して)|しらせて|リマインド(?:して)?|通知して|呼んで|よんで|起こして|おこして|声を?かけて)' +
  '(?:ほしい|欲しい|もらえますか|ください|下さい|くれますか|くれる|くれ|ちょうだい|頂戴)?(?:です|な|ね|よ)?'
const ASKED = new RegExp(
  `^(?:に|になったら)?[\\s、,]{0,3}${VERB}(?=$|[\\s、。,.!?])(?![\\s、,]*(?:もら(?:っ|え|いま)|くれた|と(?:言|いわ|いっ|いう)))`
)
const ASKED_AT_END = new RegExp(`(?:を|って|と|のこと)?${VERB}[。!?\\s]*$`)

/** 「明日18時まで仕事を終える」。時刻があれば、どんな言葉が続いても期限とみなす。 */
const DEADLINE =
  /^まで(?:に?(?:です|ね|よ)?(?=[\s。.!?]*$)|(?:に?[のはも](?=[\p{sc=Han}\p{sc=Katakana}「\s、])|に(?![もん]))?)[\s、。,.:!?~〜…ー→]*/u

/** 「金曜までに提出」。日だけのときの「明日まで有効の券」「明日までの宿題」は、文の一部とみなす。 */
const DAY_DEADLINE =
  /^まで(?:に?(?:です|ね|よ)?(?=[\s。.!?]*$)|に(?![はも])|(?!に|[のはもがでだし]|有効|限定|営業|開|空い|あい|続|ずっと|待|受付|休|勤務|通行|公開|仕事|工事|停|放送|配信|展示|セール|無料|残))[\s、。,.:!?~〜…ー→]*/

const ABOUT = 'ごろ|ころ|頃|くらい|ぐらい|ちょうど|ぴったり|きっかり'
const STARTS_ABOUT = new RegExp(`^(?:${ABOUT})`)
/** 言葉の切れ目。「今日の日記」「朝ごはん」の「今日」「朝」は、日時の続きではない。 */
const END = `(?=$|[\\s、,)\\d]|に|ね|よ|だ(?!い)|です|${ABOUT}|イチ|いち)`
const DAY_NAME =
  '(?:(?:次|今度|今週|再?来週|今月|再?来月|来年)の?\\s?)?' +
  `(?:${Object.keys(DAY_WORDS).join('|')}|[日月火水木金土]曜日?|${NUMBER}(?:月|/)${NUMBER}日?|${NUMBER}日|翌日|翌朝|前日|週末|月末)`
const CONTINUES = {
  clock: new RegExp(`${NUMBER}\\s?[時じ](?!間)|\\d:\\d\\d|正午|午[前後]`),
  /** 時刻、「30分」、「pm」で始まるもの。 */
  start: new RegExp(
    `^の?\\s?(?:${NUMBER}\\s?(?:[時じ](?!間)|分)|\\d:\\d\\d|正午|午[前後]|[ap]\\.?m(?![a-z]))`,
    'i'
  ),
  /** 切れ目のあとの「金曜」「明日の朝」「夕方」。 */
  day: new RegExp(
    `(?:^|[\\s、,(])の?(?:(?:${DAY_NAME}の?)?(?:${PERIODS})${END}|${DAY_NAME}${END}|[日月火水木金土]\\))`
  ),
  before: new RegExp(`(?:${NUMBER}|半)\\s?(?:分|時間|日|週間)前(?=$|に|から|\\s)`),
}

/**
 * 日時の続きに見える文か。読んだ日時が思い違いのおそれがあるので、知らせる文とは決めない。
 * 時刻まで読めているとき（`hasClock`）は、離れたところにある時刻は知らせる文のものとみなす。
 */
export function continuesTime(text: string, hasClock = false): boolean {
  const part = toHalfWidth(text).trim().slice(0, MAX_LENGTH)
  return (
    CONTINUES.start.test(part) ||
    CONTINUES.day.test(part) ||
    CONTINUES.before.test(part) ||
    (!hasClock && CONTINUES.clock.test(part))
  )
}

/**
 * 「明日の7時」「10分後に教えて ラーメン」のような文を、先頭から読む。
 * 日時のすぐあとに関係の分からない言葉が続くときは、読まずにundefinedを返す。
 */
export function readTimePhrase(source: string): TimePhrase | undefined {
  const text = toHalfWidth(source)
  const start = /^\s*(?:今から|いまから|あと)?\s*/.exec(text)?.[0].length ?? 0
  return readAmounts(source, text, start) ?? readDayAndClock(source, text, start)
}

function readAmounts(source: string, text: string, start: number): TimePhrase | undefined {
  const amounts: { unit: Unit; count: number }[] = []
  let position = start
  let needsAfter = false
  const half = HALF_AMOUNT.exec(text.slice(position, position + MAX_LENGTH))
  if (half !== null) {
    amounts.push(half[1] === '年' ? { unit: 'month', count: 6 } : { unit: 'minute', count: 720 })
    needsAfter = true
    position += half[0].length
  }
  while (half === null && amounts.length < 8) {
    const match = AMOUNT.exec(text.slice(position, position + 30))
    if (match === null) break
    const count = toNumber(match[1]!)
    const unit = match[2]!
    const add = (name: Unit, value: number) => amounts.push({ unit: name, count: value })
    if (match[3] !== undefined && /日|週|秒/.test(unit)) return undefined
    if (unit === '年') add('year', count)
    else if (unit.endsWith('月')) add('month', count)
    else if (unit === '週間') add('day', count * 7)
    else if (unit === '日') add('day', count)
    else if (unit === '時間') add('minute', count * 60)
    else add(unit.startsWith('分') ? 'minute' : 'second', count)
    if (match[3] !== undefined) {
      if (unit === '年') add('month', 6)
      else if (unit === '時間') add('minute', 30)
      else if (unit.startsWith('分')) add('second', 30)
      else return undefined
    }
    needsAfter ||= /年|月|日/.test(unit)
    position += match[0].length
  }
  if (amounts.length === 0 || amounts.some(({ count }) => Number.isNaN(count))) return undefined

  const after = AFTER.exec(text.slice(position, position + 10))?.[0].length ?? 0
  // 「45分に」は、45分後ではなく何時かの45分のこと
  const next = text.slice(position, position + 5)
  if (after === 0 && (needsAfter || /^(?:に|まで)/.test(next) || STARTS_ABOUT.test(next))) {
    return undefined
  }
  position += after
  // 「3日後の9時」。時間や分があるときは、時刻をつけない
  if (after > 0 && amounts.every(({ unit }) => !['minute', 'second'].includes(unit))) {
    const clocked = readClock(source, text, position)
    if (clocked !== undefined) return { amounts, ...clocked }
  }
  const tail = readTail(source, text, position, needsAfter ? 'day' : 'length')
  return tail === undefined ? undefined : { amounts, ...tail }
}

function readDayAndClock(source: string, text: string, start: number): TimePhrase | undefined {
  const day = readDay(text.slice(start, start + MAX_LENGTH))
  const position = start + (day?.length ?? 0)
  const clocked = readClock(source, text, position)
  if (clocked !== undefined) return { amounts: [], ...(day && { day: day.phrase }), ...clocked }
  if (day === undefined) return undefined
  const tail = readTail(source, text, position, 'day')
  return tail === undefined ? undefined : { amounts: [], day: day.phrase, ...tail }
}

function readDay(text: string): { phrase: DayPhrase; length: number } | undefined {
  let match = DAY_WORD.exec(text)
  if (match !== null) {
    return { phrase: { type: 'relative', ...DAY_WORDS[match[1]!]! }, length: match[0].length }
  }
  match = WEEKDAY.exec(text)
  if (match !== null) {
    const week = WEEKS[match[1] ?? '']
    return {
      phrase: {
        type: 'weekday',
        weekday: WEEKDAYS.indexOf(match[2]!),
        ...(week === undefined ? {} : { week }),
        ...(match[1] === '次' ? { following: true } : {}),
      },
      length: match[0].length,
    }
  }
  match = DATE.exec(text)
  if (match !== null && (match[4] !== '-' || match[1] !== undefined)) {
    const yearsLater = YEARS[match[2] ?? '']
    return {
      phrase: {
        type: 'date',
        month: toNumber(match[3]!),
        day: toNumber(match[5]!),
        ...(match[1] === undefined ? {} : { year: Number(match[1]) }),
        ...(yearsLater === undefined ? {} : { yearsLater }),
        ...(match[6] === undefined ? {} : { name: WEEKDAYS.indexOf(match[6]) }),
      },
      length: match[0].length,
    }
  }
  match = DAY_OF_MONTH.exec(text)
  if (match !== null) {
    const monthsLater = MONTHS[match[1] ?? '']
    return {
      phrase: {
        type: 'day-of-month',
        day: toNumber(match[2]!),
        ...(monthsLater === undefined ? {} : { monthsLater }),
        ...(match[3] === undefined ? {} : { name: WEEKDAYS.indexOf(match[3]) }),
      },
      length: match[0].length,
    }
  }
  match = END_OF_MONTH.exec(text)
  if (match !== null) {
    return {
      phrase: { type: 'end-of-month', monthsLater: MONTHS[match[1] ?? ''] ?? 0 },
      length: match[0].length,
    }
  }
  return undefined
}

/** 長く読めるものから順に試し、そのあとの文まで読めたものを使う。 */
export function readClock(
  source: string,
  text: string,
  position: number
): ({ clock: ClockPhrase } & Tail) | undefined {
  const start =
    position + (/^[の、,\s]{0,3}/.exec(text.slice(position, position + 3))?.[0] ?? '').length
  for (const pattern of CLOCKS) {
    const match = pattern.exec(text.slice(start, start + 30))
    if (match === null) continue
    const found = match[2] === undefined ? 'day' : 'clock'
    const tail = readTail(source, text, start + match[0].length, found)
    if (tail === undefined) continue
    const [, period, hour, half, minute] = match
    const clock: ClockPhrase = {
      ...(period ? { period } : {}),
      ...(hour === undefined ? {} : { hour: hour === '正午' ? 12 : toNumber(hour) }),
      minute: half === '半' ? 30 : minute === undefined ? 0 : toNumber(minute),
    }
    if (hour !== undefined && hour !== '正午' && half !== ':') clock.twelveHour = true
    if (clock.hour === undefined && PERIOD_HOURS[clock.period ?? ''] === undefined) continue
    return { clock, ...tail }
  }
  return undefined
}

/** 日時のあと。`found` は、ここまでに読めたもの。空か、「に教えて」か、空白や「に」で区切られた文だけを受け付ける。 */
export function readTail(
  source: string,
  text: string,
  position: number,
  found: 'length' | 'day' | 'clock'
): Tail | undefined {
  const about = STARTS_ABOUT.exec(text.slice(position, position + 5))
  const start = position + (about?.[0].length ?? 0)
  const rest = text.slice(start)
  if (/^[\s。!?]*$/.test(rest)) return { text: '', asked: false, deadline: false }

  const deadline = (found === 'day' ? DAY_DEADLINE : DEADLINE).exec(rest)
  if (deadline !== null) {
    const body = source.slice(start + deadline[0].length).trim()
    // 「明日まで 18時に牛乳」は、時刻を読み落としている
    if (found !== 'clock' && CONTINUES.start.test(toHalfWidth(body.slice(0, 30)))) return undefined
    return { text: body, asked: false, deadline: true }
  }
  const asked = ASKED.exec(rest.slice(0, 60))
  const separated = /^(?:(?:になったら|に(?![はも]|な[るれ]))[\s、,]*|[\s、。,]+)/.exec(rest)
  if (asked === null && separated === null) return undefined
  const skipped =
    asked === null
      ? separated![0].length
      : asked[0].length + /^[\s、。,.!?]*/.exec(rest.slice(asked[0].length))![0].length
  const end = asked === null ? (ASKED_AT_END.exec(rest.slice(-60))?.[0].length ?? 0) : 0
  const following = rest.slice(skipped, Math.max(skipped, rest.length - end)).trim()
  // 「10分後」だけは、日時の言葉が続いても変わらない
  if (
    found === 'length'
      ? CONTINUES.before.test(following)
      : continuesTime(following, found === 'clock')
  ) {
    return undefined
  }
  const body = source.slice(start + skipped, source.length - end)
  return { text: body.trim(), asked: asked !== null, deadline: false }
}

/** 読んだ形を、今の時刻から日時にする。 */
export function resolveTimePhrase(phrase: TimePhrase, now: Date): TimeReading {
  const { amounts, day, clock } = phrase
  if (amounts.length > 0) {
    const at = amounts.reduce(addAmount, now)
    return clock === undefined
      ? reading(at, now)
      : resolveClockOn({ date: startOfDay(at) }, clock, now)
  }
  if (day === undefined) return resolveClockOnly(clock!, now)

  const resolved = resolveDay(day, now)
  if ('hint' in resolved) return unclear(resolved.hint)
  const relative = day.type === 'relative' ? day : undefined
  if (clock !== undefined) {
    return resolveClockOn(
      { ...resolved, isRelativeToday: relative?.days === 0 },
      { ...clock, period: clock.period ?? relative?.period },
      now
    )
  }
  if (relative?.period !== undefined) {
    return reading(atHour(resolved.date, PERIOD_HOURS[relative.period]!, 0), now)
  }
  if (relative?.days === 0) {
    return unclear('何時か分かりませんでした…\n「今日の19時」のように書いてください！')
  }
  return readingOrNext(resolved, DEFAULT_HOUR, 0, now)
}

function resolveClockOn(
  day: { date: Date; next?: (date: Date) => Date; isRelativeToday?: boolean },
  clock: ClockPhrase,
  now: Date
): TimeReading {
  const time = resolveHour(clock)
  if (time === undefined) return unclearTime()
  const { hour } = time
  const { minute } = clock
  if (time.ambiguous && !(atHour(day.date, hour, minute) > now && isSameDay(day.date, now))) {
    const isToday = isSameDay(day.date, now)
    const afternoonAhead = isToday && atHour(day.date, hour + 12, minute) > now
    // 1時から5時は、昼と夜明け前のどちらもありうる
    if (afternoonAhead || (hour <= 5 && (!isToday || day.next !== undefined))) return askHalf(hour)
  }
  if (time.afterMidnight) {
    if (day.isRelativeToday === true) {
      // 「今夜1時」。0時を過ぎてから書いたときは、その日のうちのこと
      const early = atHour(day.date, hour - 24, minute)
      return reading(early > now ? early : atHour(day.date, hour, minute), now)
    }
    if (hour !== 24 || clock.period === '深夜') return askMidnight(day.date, hour - 24)
  }
  return readingOrNext(day, hour, minute, now)
}

/** 過ぎていて、次の週などに同じ日があれば、そちらにする。 */
function readingOrNext(
  { date, next }: { date: Date; next?: (date: Date) => Date },
  hour: number,
  minute: number,
  now: Date
): TimeReading {
  const at = atHour(date, hour, minute)
  return reading(at <= now && next !== undefined ? atHour(next(date), hour, minute) : at, now)
}

function resolveClockOnly(clock: ClockPhrase, now: Date): TimeReading {
  const today = startOfDay(now)
  const time = resolveHour(clock)
  if (time === undefined) return unclearTime()
  const hour = time.hour >= 24 ? time.hour - 24 : time.hour
  const at = atHour(today, hour, clock.minute)
  if (at > now) return reading(at, now)
  // 21時に「夜」と書かれても、明日の夜のことかは分からない
  if (clock.hour === undefined && hour === PERIOD_HOURS.夜) return reading(at, now)
  if (time.ambiguous && (atHour(today, hour + 12, clock.minute) > now || hour <= 5)) {
    return askHalf(hour)
  }
  return reading(atHour(addDays(today, 1), hour, clock.minute), now)
}

/** 0〜29時にする。24以上は、日付が変わったあとの時刻。 */
export function resolveHour({
  period,
  hour: written,
  minute,
  twelveHour,
}: ClockPhrase): { hour: number; ambiguous: boolean; afterMidnight: boolean } | undefined {
  if (minute > 59) return undefined
  const hour = written ?? PERIOD_HOURS[period ?? '']
  if (hour === undefined || !Number.isInteger(hour) || hour > 29) return undefined
  const sure = (value: number, afterMidnight = false) => ({
    hour: value,
    ambiguous: false,
    afterMidnight,
  })
  const between = (from: number, to: number) => from <= hour && hour <= to
  switch (period) {
    case undefined:
      return { hour, ambiguous: twelveHour === true && between(1, 11), afterMidnight: false }
    case '午前':
      return between(0, 11) ? sure(hour) : undefined
    case '午後':
      if (between(0, 11)) return sure(hour + 12)
      return between(13, 23) ? sure(hour) : undefined
    case '朝':
    case '早朝':
    case '明け方':
      return between(3, 11) ? sure(hour) : undefined
    case '昼':
    case 'お昼':
      if (between(0, 5)) return sure(hour + 12)
      return between(10, 17) ? sure(hour) : undefined
    case '夕方':
      if (between(3, 7)) return sure(hour + 12)
      return between(15, 19) ? sure(hour) : undefined
    default: {
      const late = period !== '夜' && period !== '晩'
      if (between(24, 29)) return sure(hour, true)
      if (hour === 12) return sure(24, true)
      if (between(0, 4)) return sure(hour + 24, true)
      if (between(late ? 10 : 5, 11)) return sure(hour + 12)
      return between(late ? 21 : 17, 23) ? sure(hour) : undefined
    }
  }
}

type ResolvedDay = { date: Date; next?: (date: Date) => Date } | { hint: string }

function resolveDay(day: DayPhrase, now: Date): ResolvedDay {
  const today = startOfDay(now)
  switch (day.type) {
    case 'relative':
      return { date: addDays(today, day.days) }
    case 'weekday': {
      if (day.week !== undefined) {
        // 1週間は月曜から日曜まで
        return {
          date: addDays(startOfISOWeek(today), day.week * 7 + ((day.weekday + 6) % 7)),
        }
      }
      const ahead = (day.weekday - today.getDay() + 7) % 7
      return {
        date: addDays(today, ahead === 0 && day.following ? 7 : ahead),
        next: (date) => addDays(date, 7),
      }
    }
    case 'end-of-month':
      return { date: startOfDay(endOfMonth(addMonths(startOfMonth(today), day.monthsLater))) }
    case 'day-of-month': {
      let month = addMonths(startOfMonth(today), day.monthsLater ?? 0)
      if (!(day.day >= 1 && day.day <= 31)) return noSuchDate()
      if (day.monthsLater === undefined) {
        // 過ぎた日なら次の月。31日は、31日のある月まで進む
        while (day.day < today.getDate() && month <= today) month = addMonths(month, 1)
        while (validDate(month.getFullYear(), month.getMonth() + 1, day.day) === undefined) {
          month = addMonths(month, 1)
        }
      }
      return checked(validDate(month.getFullYear(), month.getMonth() + 1, day.day), day.name)
    }
    case 'date': {
      if (day.year !== undefined || day.yearsLater !== undefined) {
        const year = day.year ?? today.getFullYear() + day.yearsLater!
        return checked(validDate(year, day.month, day.day), day.name)
      }
      // 2月29日は、うるう年まで進む
      const date = Array.from({ length: 9 }, (_, index) =>
        validDate(today.getFullYear() + index, day.month, day.day)
      ).find(
        (candidate) =>
          candidate !== undefined &&
          differenceInCalendarDays(today, candidate) <= PASSED_DAYS_FOR_NEXT_YEAR
      )
      return checked(date, day.name)
    }
  }
}

function checked(date: Date | undefined, weekday: number | undefined): ResolvedDay {
  if (date === undefined) return noSuchDate()
  if (weekday !== undefined && weekday !== date.getDay()) {
    const name = `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
    return {
      hint: `${name}は${WEEKDAYS[date.getDay()]}曜日です…\n日付か曜日を確かめてください！`,
    }
  }
  return { date }
}

export function noSuchDate(): { hint: string } {
  return { hint: 'その日付はカレンダーにありません…\n日付を確かめてください！' }
}

function validDate(year: number, month: number, day: number): Date | undefined {
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date
    : undefined
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1)
}

function atHour(date: Date, hour: number, minute: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute)
}

function addAmount(date: Date, { unit, count }: { unit: Unit; count: number }): Date {
  switch (unit) {
    case 'year':
      return addYears(date, count)
    case 'month':
      return addMonths(date, count)
    case 'day':
      return addDays(date, count)
    case 'minute':
      return addMinutes(date, count)
    case 'second':
      return addSeconds(date, count)
  }
}

function reading(at: Date, now: Date): TimeReading {
  if (!(at.getFullYear() <= 9999)) return noSuch()
  return { status: at > now ? 'ok' : 'past', at }
}

function noSuch(): TimeReading {
  return { status: 'unclear', ...noSuchDate() }
}

function unclear(hint: string): UnclearReading {
  return { status: 'unclear', hint }
}

export function unclearTime(): UnclearReading {
  return unclear('時刻が分かりませんでした…\n「7時」や「19:30」のように書いてください！')
}

export function askHalf(hour: number): UnclearReading {
  return unclear(
    `${hour}時が午前か午後か分かりませんでした…\n「午前${hour}時」や「${hour + 12}時」のように書いてください！`
  )
}

function askMidnight(evening: Date, hour: number): TimeReading {
  const morning = addDays(evening, 1)
  return unclear(
    '日付が変わるころなので、どちらの日か分かりませんでした…\n' +
      `「${morning.getMonth() + 1}月${morning.getDate()}日の午前${hour}時」のように書いてください！`
  )
}

/** 「二十三」や「10」を数にする。読めなければNaN。 */
export function toNumber(text: string): number {
  if (/^\d+$/.test(text)) return Number(text)
  const digits = '〇一二三四五六七八九'
  const normalized = text.replaceAll('零', '〇')
  // 「二三日」は2日か3日のことなので、数にしない
  if (/^[一二三四五六七八九]{2,}$/.test(normalized)) return Number.NaN
  if (/^[〇一二三四五六七八九]+$/.test(normalized)) {
    return Number([...normalized].map((digit) => digits.indexOf(digit)).join(''))
  }
  const match =
    /^(?:([二三四五六七八九])?(百))?(?:([二三四五六七八九])?(十))?([一二三四五六七八九])?$/.exec(
      normalized
    )
  if (match === null) return Number.NaN
  const digit = (value: string | undefined, unit: string | undefined) =>
    unit === undefined ? 0 : value === undefined ? 1 : digits.indexOf(value)
  return (
    digit(match[1], match[2]) * 100 +
    digit(match[3], match[4]) * 10 +
    digits.indexOf(match[5] ?? '〇')
  )
}
