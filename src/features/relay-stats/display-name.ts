import * as nip19 from 'nostr-tools/nip19'

const MAX_INPUT_LENGTH = 500
const MAX_NAME_LENGTH = 30
const MAX_COMBINING_MARKS = 2

const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' })

/** 名前の中で、linkや引用として働くもの。取り除いたあとに現れることがあるので、なくなるまで繰り返す。 */
const REMOVED_PATTERNS = [
  /[a-z][a-z0-9+.-]*:\/\/\S*/gi,
  /\b(?:nostr|mailto|lightning|bitcoin|tel|data|javascript):\S*/gi,
  /(?:npub|nsec|note|nevent|nprofile|naddr|nrelay|lnurl|lnbc)1[02-9ac-hj-np-z]{6,}/gi,
  /\bwww\.\S*/gi,
]

/**
 * 投稿に載せる名前。1行、30文字までにし、link・引用・hashtag・見えない文字を除く。
 * 何も残らなければ、短くしたnpubにする。
 */
export function toSafeDisplayName(name: string, pubkey: string): string {
  let safe = removeInvisible(name.slice(0, MAX_INPUT_LENGTH).toWellFormed().normalize('NFC'))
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
  safe = shorten(safe.replace(/(?<=[\p{L}\p{N}-])\.(?=[\p{L}\p{N}])/gu, '．'))
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(safe) ? safe : shortNpub(pubkey)
}

function shortNpub(pubkey: string): string {
  const npub = nip19.npubEncode(pubkey)
  return `${npub.slice(0, 9)}…${npub.slice(-4)}`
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

/** 文字の途中で切らずに、30文字（code point）までにする。 */
function shorten(name: string): string {
  if ([...name].length <= MAX_NAME_LENGTH) {
    return name
  }
  let result = ''
  let length = 0
  for (const { segment } of graphemes.segment(name)) {
    length += [...segment].length
    if (length > MAX_NAME_LENGTH - 1) break
    result += segment
  }
  return `${result.trimEnd()}…`
}
