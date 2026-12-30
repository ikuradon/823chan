const MAX_INPUT_LENGTH = 500
const MAX_COMBINING_MARKS = 2

const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' })

/** 文の中で、linkや引用として働くもの。取り除いたあとに現れることがあるので、なくなるまで繰り返す。 */
const REMOVED_PATTERNS = [
  /[a-z][a-z0-9+.-]*:\/\/\S*/gi,
  /\b(?:nostr|mailto|lightning|bitcoin|tel|data|javascript):\S*/gi,
  /(?:npub|nsec|note|nevent|nprofile|naddr|nrelay|lnurl|lnbc)1[02-9ac-hj-np-z]{6,}/gi,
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
