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
  '(?:でき(?:た|ました)|(?:終|お)わ(?:った|りました|り)|完了(?:しました|した)?|済み?|やった|やりました|done)'
const REMOVE =
  '(?:(?:消|け)して(?:ください|ほしい)?|消す|削除(?:してください|して|する)?|取り消して|取り消し|やめた|delete|del|remove)'
/** 頼みのあとは、終わりか、「！やったー」「 ありがとう」のような言葉だけ。「できた？」は頼みではない。 */
const DONE =
  '(?:です|よ|ね)?[~〜ー]*(?:[\\s。、.,!~〜ー…\\p{Extended_Pictographic}]*$|[。!…\\p{Extended_Pictographic}][^\\d?]*$|[\\s、]+ありがと[^\\d?]*$)'
const NUMBER = '(\\d{1,6})\\s?(?:番目?)?'
const LIST = new RegExp(
  `^を?(?:(?:一覧|リスト|list)(?:を?(?:見せて|みせて|教えて))?|見せて|みせて|教えて)?\\s*(?:(\\d{1,3})(?:ページ)?)?${MARKS}$`,
  'i'
)
const SHOW = new RegExp(
  `^${NUMBER}(?:を?\\s?(?:見せて|みせて|教えて)|の?\\s?(?:全文|全部|中身|詳しく|くわしく|読んで))?${MARKS}$`
)
const SEARCH = /^(?:探|さが)して[\s、,:]+(.+)$/
const SEARCH_AFTER = new RegExp(`^(.+?)(?:を|\\s)\\s*(?:探|さが)して${MARKS}$`)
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

  const operation = readOperation(text.slice(start, Math.max(start, end)), kind)
  if (operation !== undefined) return operation
  // 「todo2つ」のように続けて書いたもの
  if (start === keyword || CHAT.test(text.slice(start))) return null
  return { type: 'add', text: source.slice(start, end) }
}

function readOperation(text: string, kind: EntryKind): EntryRequest | undefined {
  if (text.length > 200) return undefined
  const isTodo = kind === 'todo'
  const shown = SHOW.exec(text)
  if (shown !== null) return { type: 'show', number: Number(shown[1]) }
  const listed = LIST.exec(text)
  if (listed !== null) return { type: 'list', page: Math.max(1, Number(listed[1] ?? 1)) }

  for (const [type, word] of [...(isTodo ? [['finish', FINISH]] : []), ['remove', REMOVE]]) {
    const match =
      new RegExp(`^${NUMBER}[をはが]?\\s*${word}${DONE}`, 'iu').exec(text) ??
      new RegExp(`^${word}${MARKS}${NUMBER}${MARKS}$`, 'iu').exec(text)
    if (match !== null) return { type: type as 'finish' | 'remove', number: Number(match[1]) }
    // 「1 2 できた」「1 できた、2も」「1 削除 ボタンを作る」は、何も消さずに聞き返す
    if (
      new RegExp(`^${word}${MARKS}$`, 'iu').test(text) ||
      new RegExp(
        `^(?:${NUMBER}[\\s、,と]+){0,20}${NUMBER}[をはが]?\\s*${word}(?:です|よ|ね)?(?=[\\s、。,.!?~〜ー…])`,
        'iu'
      ).test(text) ||
      new RegExp(`^(?:${NUMBER}[\\s、,と]+){1,20}${NUMBER}[をはが]?\\s*${word}${DONE}`, 'iu').test(
        text
      )
    ) {
      return { type: 'which' }
    }
  }
  if (isTodo) return undefined
  if (new RegExp(`^(?:探|さが)して${MARKS}$`).test(text)) return { type: 'search', words: '' }
  const words = (SEARCH.exec(text) ?? SEARCH_AFTER.exec(text))?.[1]
  return words === undefined ? undefined : { type: 'search', words: words.trim() }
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
