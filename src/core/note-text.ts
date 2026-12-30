const PERSON = '(?:nostr:)?(?:npub|nprofile)1[02-9ac-hj-np-z]{6,}'
const PEOPLE = new RegExp(PERSON, 'gi')
const CALLS = new RegExp(
  `^(?:\\s+|${PERSON}|@?(?:823chan|やぶみちゃん|やぶみん|823)(?:[、,!！\\s]+|$))+`,
  'i'
)
const SECRET_KEY = /nsec1[02-9ac-hj-np-z]{6,}/i

/** 全角の英数字・記号・空白を半角にする。文字の数は変えない。 */
export function toHalfWidth(text: string): string {
  return text
    .replace(/[！-～]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .replaceAll('\u3000', ' ')
}

/** 人への言及を除く。 */
export function withoutPeople(text: string): string {
  return text.replace(PEOPLE, ' ').trim()
}

/** 「nostr:npub1… やぶみちゃん、」のような、先頭の呼びかけを除く。 */
export function withoutCalls(content: string): string {
  return content.replace(CALLS, '')
}

/** 呼びかけと人への言及を除いた、頼みごとの文。 */
export function requestText(content: string): string {
  return withoutPeople(withoutCalls(content))
}

/** 見えない文字と、文字に重ねる記号を除く。見分けるためだけに使う。 */
export function withoutInvisible(text: string): string {
  return text.replace(
    /[\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{M}\p{Default_Ignorable_Code_Point}\u2800]+/gu,
    ''
  )
}

/**
 * 秘密鍵（nsec）らしいものを含むか。含む文は、保存も返信もしない。
 * 間に見えない文字があっても、除けば使える鍵になるので、除いた形で見る。
 */
export function containsSecretKey(text: string): boolean {
  return SECRET_KEY.test(toHalfWidth(withoutInvisible(text)))
}

export const SECRET_KEY_WARNING =
  'それは秘密鍵(nsec)みたいです！！\n公開の投稿に書いた鍵は、もう誰でも使えてしまいます…\nその鍵は使うのをやめて、新しい鍵に移ってください！'
