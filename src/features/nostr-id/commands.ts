import * as nip19 from 'nostr-tools/nip19'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import {
  containsSecretKey,
  SECRET_KEY_WARNING,
  toHalfWidth,
  withoutInvisible,
} from '@/core/note-text.js'
import { toPlainText } from '@/core/plain-text.js'

const QUESTION =
  /(?:^|\s)これ(?:なに|なあに|何)[\s:?、]*((?:nostr:)?(?:npub|nprofile|note|nevent|naddr|nsec)1[a-z0-9]+)/i

export function createNostrIdCommands(): CommandDefinition[] {
  return [
    defineCommand({
      name: 'nostr-id',
      help: {
        group: 'しらべる',
        usage: 'これなに <NostrのID>',
        description: 'IDの中身を読みます！ 例: これなに nostr:nevent1…',
      },
      match: (content) => {
        const id = QUESTION.exec(toHalfWidth(withoutInvisible(content)))?.[1]
        if (id === undefined) return null
        return containsSecretKey(content) ? { secret: true as const } : { secret: false, id }
      },
      handle: async (context, request) => {
        await context.reply(request.secret ? SECRET_KEY_WARNING : describeNostrId(request.id))
        return 'handled'
      },
    }),
  ]
}

/** IDに書いてあることだけを答える。中のリレーには接続しない。 */
export function describeNostrId(id: string): string {
  const decoded = decode(id)
  switch (decoded?.type) {
    case 'npub':
      return ['人の公開鍵(npub)です！', `hex: ${decoded.data}`].join('\n')
    case 'nprofile':
      return [
        '人の公開鍵(nprofile)です！',
        nip19.npubEncode(decoded.data.pubkey),
        `hex: ${decoded.data.pubkey}`,
        hints(decoded.data.relays),
      ].join('\n')
    case 'note':
      return ['投稿のID(note)です！', `hex: ${decoded.data}`].join('\n')
    case 'nevent': {
      const { author, id: eventId, kind, relays } = decoded.data
      return [
        '投稿のID(nevent)です！',
        `hex: ${eventId}`,
        ...(kind === undefined ? [] : [`種類: kind ${kind}`]),
        ...(author ? [`作者: ${nip19.npubEncode(author)}`] : []),
        hints(relays),
      ].join('\n')
    }
    case 'naddr': {
      const { identifier, kind, pubkey, relays } = decoded.data
      const name = toPlainText(identifier, 30)
      return [
        '書きかえられる投稿の住所(naddr)です！',
        `種類: kind ${kind}`,
        ...(name === '' ? [] : [`名前: ${name}`]),
        `作者: ${nip19.npubEncode(pubkey)}`,
        hints(relays),
      ].join('\n')
    }
    default:
      return 'IDを読み取れませんでした…\n途中で切れていないか確かめてください！'
  }
}

function hints(relays: readonly string[] | undefined): string {
  return `ヒントのリレー: ${relays?.length ?? 0}つ`
}

function decode(id: string): nip19.DecodedResult | undefined {
  try {
    return nip19.decode(id.replace(/^nostr:/i, '').toLowerCase())
  } catch {
    // 元のerrorには入力された文が入っているので、引き継がない
    return undefined
  }
}
