const CALLS = /^(?:@?(?:823chan|やぶみちゃん|やぶみん|823)(?:[、,!！\s]+|$)|@\S+\s+)+/i
const PERSON = /(?:nostr:)?(?:npub|nprofile)1[02-9ac-hj-np-z]{6,}/gi
const SECRET_KEY = /nsec1[02-9ac-hj-np-z]{6,}/i

/** 全角の英数字・記号・空白を半角にする。文字の数は変えない。 */
export function toHalfWidth(text: string): string {
  return text
    .replace(/[！-～]/g, (character) => String.fromCharCode(character.charCodeAt(0) - 0xfee0))
    .replaceAll('\u3000', ' ')
}

/** 人への言及を除く。 */
export function withoutPeople(text: string): string {
  return text.replace(PERSON, ' ').trim()
}

/** 「nostr:npub1… やぶみちゃん、」のような呼びかけを除いた、頼みごとの文。 */
export function requestText(content: string): string {
  return withoutPeople(content).replace(CALLS, '')
}

/** 秘密鍵（nsec）らしいものを含むか。含む文は、保存も返信もしない。 */
export function containsSecretKey(text: string): boolean {
  return SECRET_KEY.test(toHalfWidth(text))
}

export const SECRET_KEY_WARNING =
  'それは秘密鍵(nsec)みたいです！！\n公開の投稿に書いた鍵は、もう誰でも使えてしまいます…\nその鍵は使うのをやめて、新しい鍵に移ってください！'
