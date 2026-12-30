const MAX_INPUT_LENGTH = 500
const MAX_COMBINING_MARKS = 2

/** NostrのID、Lightningの請求（金額つきの「lnbc2500u1…」も）の先頭。 */
const ID_HEAD =
  '(?:(?:npub|nsec|note|nevent|nprofile|naddr|nrelay|lnurl|lno)1|ln(?:bcrt|bc|tbs|tb)\\d*[munp]?1)'

const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' })

/** 文の中で、linkや引用として働くもの。取り除いたあとに現れることがあるので、なくなるまで繰り返す。 */
const REMOVED_PATTERNS = [
  /[a-z][a-z0-9+.-]*:\/\/\S*/gi,
  /\b(?:nostr|mailto|lightning|bitcoin|tel|data|javascript):\S*/gi,
  new RegExp(`${ID_HEAD}[02-9ac-hj-np-z]{6,}`, 'gi'),
  /\bwww\.\S*/gi,
]

/**
 * 人が書いた短い文を、投稿に載せられる形にする。1行、`maxLength` 文字までにし、
 * link・引用・hashtag・見えない文字を除く。読める文字が残らなければ空文字。
 */
export function toPlainText(text: string, maxLength: number): string {
  let safe = removeInvisible(text.slice(0, MAX_INPUT_LENGTH).toWellFormed().normalize('NFC'))
  for (let previous = ''; previous !== safe; ) {
    previous = safe
    for (const pattern of REMOVED_PATTERNS) {
      safe = safe.replace(pattern, ' ')
    }
    safe = safe
      .replace(/[#＃]+(?=\S)/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }
  // 「example.com」のような名前は、linkにならない点に変えて読めるまま残す
  safe = shorten(safe.replace(/(?<=[\p{L}\p{N}-])\.(?=[\p{L}\p{N}])/gu, '．'), maxLength)
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(safe) ? safe : ''
}

/** 見た目の文字数（絵文字も1つ）が `limit` を超えるか。超えたところで数えるのをやめる。 */
export function isLongerThan(text: string, limit: number): boolean {
  const counted = Iterator.from(graphemes.segment(text)).take(limit + 1)
  return counted.toArray().length > limit
}

/** 覚えておく文。改行は残し、空の行と見えない文字を除く。linkなどは書かれたとおり残す。 */
export function toStoredText(text: string): string {
  return text
    .toWellFormed()
    .normalize('NFC')
    .split(/[\n\r\u2028\u2029]+/)
    .map((line) => removeInvisible(line).trim())
    .filter((line) => line !== '')
    .join('\n')
}

const ID = new RegExp(
  `(?:nostr:\\s*)*(${ID_HEAD}[02-9ac-hj-np-z]{4}|(?:cashu|creq)[ab][\\w-]{4})[\\w-]+`,
  'gi'
)

/**
 * 本人の文を、botの投稿に載せる形にする。言葉は残し、link・引用・hashtagとしては働かない形に変える。
 * 「https://example.com/ #タグ」は「https：//example．com/ # タグ」になる。
 */
export function toInactiveText(text: string): string {
  return text
    .replace(ID, '$1…')
    .replaceAll('://', '：//')
    .replace(/\b(nostr|mailto|lightning|bitcoin|tel|data|javascript|magnet):/gi, '$1：')
    .replace(/(?<=[\p{L}\p{N}-])\.(?=\p{L})/gu, '．')
    .replace(/([#＃])(?=[^\s#＃])(?!\ufe0f|\u20e3)/g, '$1 ')
}

/** 1行にして、`maxLength` 文字までにする。 */
export function toInactiveLine(text: string, maxLength: number): string {
  return shorten(toInactiveText(text).replace(/\s+/g, ' '), maxLength)
}

/** 改行は空白にし、見えない文字と文字の向きを変える文字を除く。絵文字をつなぐ文字は残す。 */
function removeInvisible(name: string): string {
  const visible = name
    .replace(/[\s\p{Zl}\p{Zp}\p{Cc}]+/gu, ' ')
    .replace(
      /(?<!\p{Extended_Pictographic}|\ufe0f|\p{Emoji_Modifier})\u200d|\u200d(?!\p{Extended_Pictographic})/gu,
      ''
    )
    .replace(/(?<![\p{Extended_Pictographic}#*0-9])\ufe0f/gu, '')
    .replace(
      /(?!\u200d|\ufe0f)[\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu,
      ''
    )
  return visible.replace(/(\p{M})\p{M}*/gu, (marks) =>
    [...marks].slice(0, MAX_COMBINING_MARKS).join('')
  )
}

/** 文字の途中で切らずに、`maxLength` 文字（code point）までにする。 */
function shorten(name: string, maxLength: number): string {
  if ([...name].length <= maxLength) {
    return name
  }
  let result = ''
  let length = 0
  for (const { segment } of graphemes.segment(name)) {
    length += [...segment].length
    if (length > maxLength - 1) break
    result += segment
  }
  return `${result.trimEnd()}…`
}
