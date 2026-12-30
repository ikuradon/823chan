import { toHalfWidth } from '@/core/note-text.js'
import {
  continuesTime,
  NUMBER,
  PERIODS,
  readTimePhrase,
  resolveTimePhrase,
  type TimeReading,
} from '@/features/reminder/japanese-time.js'

const UNREADABLE =
  'いつまでなのか読み取れませんでした…\n「todo 明日18時まで 牛乳を買う」のように書いてください！'

export type Deadline =
  /** `mentionsTime` は、お知らせする日時としては読まなかった日時があること。 */
  | { status: 'none'; mentionsTime: boolean }
  | { status: 'found'; reading: TimeReading; text: string }

/** 「明日18時まで 牛乳を買う」か「牛乳を買う 明日18時まで」を読む。「まで」のない日時は、文の一部とみなす。 */
export function readDeadline(source: string, now: Date): Deadline {
  const phrase = readTimePhrase(source)
  if (phrase?.deadline === true) {
    return { status: 'found', reading: resolveTimePhrase(phrase, now), text: phrase.text }
  }

  // 「牛乳を買う 明日の 18時まで」は、長く読めるほうを使う
  const text = toHalfWidth(source).trimEnd()
  const from = Math.max(0, text.length - 40)
  let endsWithTime = false
  for (const { index, 0: gap } of text.slice(from).matchAll(/[\s、,]+/g)) {
    const last = readTimePhrase(text.slice(from + index + gap.length))
    if (last === undefined || last.text !== '') continue
    if (!last.deadline) {
      endsWithTime = true
      continue
    }
    const before = source.slice(0, from + index).trim()
    return {
      status: 'found',
      reading: continuesTime(before)
        ? { status: 'unclear', hint: UNREADABLE }
        : resolveTimePhrase(last, now),
      text: before,
    }
  }

  // 「来週まで 牛乳」を、日時のないtodoとして黙って受け付けない
  const until = [
    /^(.{1,25}?)まで(?=に?(?:[\s、。,!?]|$))/.exec(text),
    /(?:^|[\s、,])([^\s、,]{1,25})までに?[。!?\s]*$/.exec(text.slice(from)),
  ]
  if (until.some((match) => match !== null && isAboutTime(match[1]!))) {
    return { status: 'found', reading: { status: 'unclear', hint: UNREADABLE }, text: '' }
  }
  return {
    status: 'none',
    mentionsTime:
      (phrase !== undefined && phrase.text !== '') || endsWithTime || UNREAD_TIME.test(text),
  }
}

const TIME_WORD = new RegExp(
  `^(?:再?来週|今週|今?週末|再?来月|今月|再?来年|今年|年末|年内|年明け|毎|平日|${NUMBER}(?:分|時間|日|週間|[かヶケ]月|月|年))`
)

/** お知らせする日時としては読まないが、期限らしい書き方。 */
const UNREAD_TIME = new RegExp(
  `(?:${NUMBER}(?:時|じ|分|日|月)|時半|\\d:\\d\\d|曜日?|今日|きょう|明日|あした|明後日|あさって|今週|来週|週末|月末|今月|来月|年末|年内|正午|${PERIODS})(?:中|いっぱい)?まで` +
    `|(?:時間|分|日|週間)以内|[日週月年][中内](?=$|[に\\s、。,!?])|締め?切|〆切|しめきり|日締め`
)

function isAboutTime(text: string): boolean {
  // 「10時から11時まで」は、いつまでにするかではない
  return !text.includes('から') && (continuesTime(text) || TIME_WORD.test(text))
}
