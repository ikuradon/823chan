export interface ForecastRequest {
  /** 時の言葉を除いた地名。なければ空文字。 */
  place: string
  /** 今日からの日数。1日だけを聞かれたと分かるときに限る。 */
  day: number | undefined
}

const DAYS: Readonly<Record<string, number>> = {
  今日: 0,
  きょう: 0,
  本日: 0,
  今朝: 0,
  今夜: 0,
  今晩: 0,
  明日: 1,
  あした: 1,
  あす: 1,
  明朝: 1,
  明晩: 1,
  明後日: 2,
  あさって: 2,
  明明後日: 3,
  明々後日: 3,
  しあさって: 3,
}
/** 地名の一部とは考えにくく、「明日東京」のように続けて書かれても除く言葉。明日香・明日風は地名。 */
const TIME =
  'しあさって|明[々明]後日|明後日|あさって|今日|本日|今朝|今夜|今晩|明日(?!香|風(?:の|$))|あした|明朝|明晩|[今来]?週末|[今来再]週|' +
  '(?:\\d{1,2}[月/])?\\d{1,2}日(?!市)|\\d{1,2}/\\d{1,2}|[月火水木金土日]曜日?'
/** 地名の一部にもなる（朝日、夜須）ので、「の」などで切れているときだけ除く言葉。夜の森・今の浦は地名。 */
const PART = '今(?!の浦(?:の|$))|現在|朝|昼|夕方|夜(?!の森(?:の|$))|晩|午前|午後|週間'
/** 日を指すが「あすか」「きょうと」の一部にもなるので、PARTと同じく切れているときだけ除く言葉。 */
const KANA_DAY = 'あす|きょう'
const LEADING = new RegExp(
  `^(?:(${TIME})[のはも]?|(${KANA_DAY})(?=(?:${PART})?(?:[のはも]|$))[のはも]?|(?:${PART})(?:[のはも]|$))`
)
const TRAILING = new RegExp(
  `(?:[のはも]?(${TIME})|[のはも](${KANA_DAY})|(?:[のはも]|(?<=${TIME}|[のはも](?:${KANA_DAY})))(?:${PART}))$`
)

/** 「明日の東京」「東京の明日の朝」から時の言葉を除く。 */
function splitTime(phrase: string): { place: string; times: string[] } {
  const times: string[] = []
  let place = phrase
  for (const pattern of [LEADING, TRAILING]) {
    for (let match = pattern.exec(place); match !== null; match = pattern.exec(place)) {
      const time = match[1] ?? match[2]
      if (time !== undefined) times.push(time)
      place = place.replace(pattern, '')
    }
  }
  return { place, times }
}

/** 時の言葉と地名を読む範囲の文字数。地名には十分に長い。 */
const MAX_PHRASE_LENGTH = 500

/**
 * 空白を含まない文字の並びのうち、`ending` の直前まで。最初に `ending` を含む並びの、最後の `ending` を使う。
 * `/(\S+)ending(?!except)/` と同じ結果を、文の長さに比例した時間で求める。
 */
export function findPhraseBefore(
  content: string,
  ending: string,
  except?: string
): { before: string; phrase: string } | null {
  for (const { 0: run, index } of content.matchAll(/\S+/g)) {
    let end = run.lastIndexOf(ending)
    while (end > 0 && except !== undefined && run.startsWith(except, end + ending.length)) {
      end = run.lastIndexOf(ending, end - 1)
    }
    if (end > 0) return { before: content.slice(0, index), phrase: run.slice(0, end) }
  }
  return null
}

/**
 * 「<場所>の天気」の `phrase` と、空白で区切られたその前の文。
 * 後ろから時の言葉と地名を1つ読み、関係のない言葉が出たらやめる。
 */
export function parseForecastPhrase(before: string, phrase: string): ForecastRequest {
  const text = phrase
    .slice(-MAX_PHRASE_LENGTH)
    // 「東京（明日）」の括弧は外し、「府中（広島）」は残す
    .replace(/[（(]([^（）()]*)[）)]/g, (whole, inner: string) =>
      splitTime(inner).place === '' ? `、${inner}、` : whole
    )
    // 「（明日の東京の天気）」の閉じていない括弧
    .replace(/[（(](?=[^）)]*$)/g, '、')
  const phrases = [
    ...before.slice(-MAX_PHRASE_LENGTH).split(/\s+/),
    ...text.split(/[、。，．,!！?？「」『』]/),
  ]

  let place = ''
  const times: string[] = []
  for (const part of phrases.reverse()) {
    if (/^(?:@|#|nostr:|https?:)/.test(part)) break
    const split = splitTime(part)
    if (place !== '' && split.place !== '') break
    times.push(...split.times)
    place ||= split.place
  }
  return { place, day: singleDay(times) }
}

/** commandの引数。空白で区切られた語のうち、時の言葉でないものをすべて地名とする。 */
export function parseForecastArguments(text: string): ForecastRequest {
  const words = text.slice(0, MAX_PHRASE_LENGTH).split(/\s+/).map(splitTime)
  return {
    place: words
      .map(({ place }) => place)
      .filter((place) => place !== '')
      .join(' '),
    day: singleDay(words.flatMap(({ times }) => times)),
  }
}

function singleDay(times: readonly string[]): number | undefined {
  const [day, ...others] = new Set(times.map((time) => DAYS[time]))
  return others.length === 0 ? day : undefined
}
