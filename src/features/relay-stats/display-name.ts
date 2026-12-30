import * as nip19 from 'nostr-tools/nip19'

import { toPlainText } from '@/core/plain-text.js'

const MAX_NAME_LENGTH = 30

/** 投稿に載せる名前。何も残らなければ、短くしたnpubにする。 */
export function toSafeDisplayName(name: string, pubkey: string): string {
  return toPlainText(name, MAX_NAME_LENGTH) || shortNpub(pubkey)
}

function shortNpub(pubkey: string): string {
  const npub = nip19.npubEncode(pubkey)
  return `${npub.slice(0, 9)}…${npub.slice(-4)}`
}
