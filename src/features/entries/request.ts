import * as nip19 from 'nostr-tools/nip19'

import { toHalfWidth, withoutCalls } from '@/core/note-text.js'
import type { EntryKind } from '@/core/state.js'

export type EntryRequest =
  | { type: 'add'; text: string }
  | { type: 'list'; page: number }
  | { type: 'show' | 'finish' | 'remove'; number: number }
  | { type: 'search'; words: string }
  /** 「todo できた」のように、番号が足りないか、1つに決まらない。 */
  | { type: 'which' }

const KEYWORDS: Readonly<Record<EntryKind, RegExp>> = {
  todo: /^to-?do(?=$|[\s、。,.:!?\d])/i,
  memo: /^(?:メモ|めも|memo)(?=$|[\s、。,.:!?\d])/i,
}
const MARKS = '[\\s、。,.!?~〜ー…]*'
const FINISH =
  /^(?:でき(?:ました|た)|(?:終|お)わ(?:りました|った|り)|完了(?:しました|した)?|済み?|やりました|やった|done)/i
const REMOVE =
  /^(?:(?:消|け)して(?:ください|ほしい)?|消す|削除(?:してください|して|する)?|(?:消|け)しといて|取り消して|取り消し|やめた|delete|del|remove)/i
/** 「できた」「消して」に添えてよい言葉。ほかの言葉があれば、別の用事かもしれないので聞き返す。 */
const ASIDE =
  /^(?:[\s、。,.!~〜ー…♪☆★()^_;・w笑oOωДд▽´`*]|(?![❓❔⁉])\p{Extended_Pictographic}|\u200d|\ufe0f|\p{Emoji_Modifier}|です|よ|ね|ぞ|わ|サンキュー|ありがとう?(?:ございます|ございました)?|やった|わーい|お?疲れた|(?:お願い|おねがい)(?:します)?|よろしく(?:お願いします)?|やぶみちゃん|やぶみん|823chan)*$/iu
const PEOPLE = /(?:nostr:)?(?:npub|nprofile)1[02-9ac-hj-np-z]+/gi
const NUMBER = '(\\d{1,6})\\s?(?:番目?)?'
/** 「1」「2番を」「1と2」。 */
const NUMBERS = /^(?:\d{1,6}(?:番目?)?[\s、,とをはが]*)+/
const LOOK = '(?:見せて|みせて|教えて|読んで)(?:ください)?'
const LIST = new RegExp(
  `^を?(?:(?:一覧|リスト|list)(?:を?${LOOK})?|${LOOK})?\\s*(?:(\\d{1,3})(?:ページ)?)?${MARKS}$`,
  'i'
)
const SHOW = new RegExp(
  `^${NUMBER}[のを]?\\s?(?:全文|全部|中身|詳しく|くわしく)?を?(?:${LOOK})?${MARKS}$`
)
const SEARCH = /^(?:探|さが)して[\s、,:]+(.+)$/
const SEARCH_AFTER = new RegExp(`^(.+?)(?:を|\\s)\\s*(?:探|さが)して(?:ください)?${MARKS}$`)
/** 頼みごとではなく、話の続きに見える文。 */
const CHAT =
  /^(?:(?:は|が|を|も|の|に|と|で|とか)(?=[\s、。,]|$)|って|ありがと|サンクス|助か|(?:し(?:た|て|ました|とい?て)|(?:取|と)っ(?:た|て|とい?て))(?:ね|よ|ください|ほしい)?(?=[\s、。!?]|$)|(?:よろしく|お願い|おねがい)(?:します)?[\s。!?]*$)/

/** 投稿の先頭に合言葉があるときだけ読む。 */
export function readEntryRequest(
  content: string,
  kind: EntryKind,
  botPublicKey: string
): EntryRequest | null {
  const source = withoutCalls(content)
  const text = toHalfWidth(source)
  const keyword = KEYWORDS[kind].exec(text)?.[0].length
  if (keyword === undefined) return null
  const start = keyword + /^[\s、。,.:!?]*/.exec(text.slice(keyword))![0].length
  const end = withoutLastCalls(text, botPublicKey)

  const operation = readOperation(text.slice(start, Math.max(start, end)), kind, botPublicKey)
  if (operation !== undefined) return operation
  // 「todo2つ」のように続けて書いたもの
  if (start === keyword || CHAT.test(text.slice(start))) return null
  return { type: 'add', text: source.slice(start, end) }
}

function readOperation(
  written: string,
  kind: EntryKind,
  botPublicKey: string
): EntryRequest | undefined {
  if (written.length > 200) return undefined
  const text = written.replaceAll('下さい', 'ください')
  const isTodo = kind === 'todo'
  const shown = SHOW.exec(text)
  if (shown !== null) return { type: 'show', number: Number(shown[1]) }
  const listed = LIST.exec(text)
  if (listed !== null) return { type: 'list', page: Math.max(1, Number(listed[1] ?? 1)) }

  const request =
    (isTodo ? readChange(text, 'finish', FINISH, botPublicKey) : undefined) ??
    readChange(text, 'remove', REMOVE, botPublicKey)
  if (request !== undefined) return request
  if (isTodo) return undefined
  if (new RegExp(`^(?:探|さが)して${MARKS}$`).test(text)) return { type: 'search', words: '' }
  const words = (SEARCH.exec(text) ?? SEARCH_AFTER.exec(text))?.[1]
  return words === undefined ? undefined : { type: 'search', words: words.trim() }
}

/** 「1 できた」「できた 1」。番号が1つで、ほかに用事が書かれていないときだけ、頼みとして読む。 */
function readChange(
  text: string,
  type: 'finish' | 'remove',
  words: RegExp,
  botPublicKey: string
): EntryRequest | undefined {
  let numbers = NUMBERS.exec(text)?.[0] ?? ''
  let rest = text.slice(numbers.length)
  const word = words.exec(rest)?.[0]
  if (word === undefined) return undefined
  rest = rest.slice(word.length)
  if (numbers === '') {
    const gap = /^[\s、。,.!:]*/.exec(rest)![0].length
    numbers = NUMBERS.exec(rest.slice(gap))?.[0] ?? ''
    if (numbers !== '') rest = rest.slice(gap + numbers.length)
    // 「完了 報告」「消しゴム」は、番号のない別の文
    else if (!ASIDE.test(rest)) return undefined
  }
  const aside = rest.replace(PEOPLE, (mention) => (isPerson(mention, botPublicKey) ? '' : mention))
  const [number, ...others] = numbers.match(/\d+/g) ?? []
  if (number !== undefined && others.length === 0 && ASIDE.test(aside)) {
    return { type, number: Number(number) }
  }
  // 「1 できた人を数える」のように、言葉が続いているもの。「できたよ！褒めて」「消してくれる？」は聞き返す
  const next = aside.replace(/^(?:です|よ|ね|ぞ|わ)+(?![\p{L}\p{N}])/u, '')
  return /^(?!くれ|もら)[\p{L}\p{N}]/u.test(next) && !ASIDE.test(aside)
    ? undefined
    : { type: 'which' }
}

/** 終わりにあるbotの宛名と空白を除いた長さ。ほかの人への言及は、文の一部として残す。 */
function withoutLastCalls(text: string, botPublicKey: string): number {
  let end = text.trimEnd().length
  for (;;) {
    let start = end
    while (start > 0 && end - start < 2_000 && !/\s/.test(text[start - 1]!)) start -= 1
    if (!isPerson(text.slice(start, end), botPublicKey)) return end
    end = text.slice(0, start).trimEnd().length
  }
}

function isPerson(mention: string, publicKey: string): boolean {
  const id = /^(?:nostr:)?((?:npub|nprofile)1[02-9ac-hj-np-z]+)$/i.exec(mention)?.[1]
  if (id === undefined) return false
  try {
    const { type, data } = nip19.decode(id.toLowerCase())
    return (
      (type === 'npub' && data === publicKey) || (type === 'nprofile' && data.pubkey === publicKey)
    )
  } catch {
    return false
  }
}
