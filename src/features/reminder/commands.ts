import * as chrono from 'chrono-node'
import { format, fromUnixTime } from 'date-fns'
import * as nip19 from 'nostr-tools/nip19'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import type { Reminder } from '@/core/state.js'
import type { Logger } from '@/ports/logger.js'

/** 日時を読む範囲の文字数。 */
const MAX_DATE_TEXT_LENGTH = 500
/** 新しく受け付けるときの上限。すでにある予定は、超えていても残す。 */
const MAX_REMINDERS_PER_USER = 20
const MAX_REMINDERS = 2_000
/** 見た目の文字数。絵文字も1つと数える。 */
const MAX_CONTENT_LENGTH = 200
const graphemes = new Intl.Segmenter('ja', { granularity: 'grapheme' })
const FAILED = '正しく処理できませんでした…'

export interface ReminderCommandDependencies {
  logger: Logger
}

export function createReminderCommands(
  dependencies: ReminderCommandDependencies
): CommandDefinition[] {
  return [
    defineCommand({
      name: 'reminder',
      help: {
        usage: 'remind <希望時間>|list|del <イベントID>',
        description: 'リマインダを登録・表示・削除します！',
      },
      match(content) {
        const match = content.match(/\bremind\s(.+)/i)
        return match?.[1] ?? null
      },
      handle: async (context, command) => {
        const { system } = context
        const before = system.reminderList
        const result = executeReminderCommand(command, context.event, before, context.clock.now())
        let { content } = result
        if (result.reminders !== before) {
          // 「お知らせします」と答えた予定が再起動で消えないよう、答える前に保存する
          system.reminderList = result.reminders
          try {
            context.saveState()
          } catch (error) {
            system.reminderList = before
            dependencies.logger.error('reminderの保存に失敗しました', error)
            content = FAILED
          }
        }
        await context.reply(content)
        return 'handled'
      },
    }),
  ]
}

export function executeReminderCommand(
  command: string,
  event: {
    id: string
    pubkey: string
    kind: number
    tags: string[][]
  },
  reminders: Reminder[],
  now: Date
): { content: string; reminders: Reminder[] } {
  if (/^list$/i.test(command)) {
    const entries = reminders.filter((reminder) => reminder.eventPubkey === event.pubkey)
    const content =
      entries.length === 0
        ? 'あなた宛に現在登録されている通知予定は以下の通りです！\n見つかりませんでした…'
        : `あなた宛に現在登録されている通知予定は以下の通りです！\n${entries
            .map(
              (reminder) =>
                `${format(new Date(reminder.remindAt), 'yyyy-MM-dd HH:mm')} => nostr:${nip19.noteEncode(
                  reminder.eventId
                )}`
            )
            .join('\n')}\n`
    return { content, reminders }
  }

  const deleteMatch = command.match(/^del\s(.+)$/i)
  if (deleteMatch !== null) {
    const query = decodeEventId(deleteMatch[1].replace('nostr:', ''))
    const remaining = reminders.filter(
      (reminder) => !(reminder.eventPubkey === event.pubkey && reminder.eventId === query)
    )
    return {
      content: `指定されたノート( nostr:${encodeNote(
        query
      )} )宛てにあなたが作成した通知を全て削除しました！`,
      reminders: remaining.length === reminders.length ? reminders : remaining,
    }
  }

  const separator = command.indexOf('!!!')
  const dateText = (separator === -1 ? command : command.slice(0, separator))
    .trim()
    .slice(0, MAX_DATE_TEXT_LENGTH)
  const content = (separator === -1 ? '' : command.slice(separator + 3)).trim()
  const remindAt =
    chrono.parseDate(dateText, { instant: now }, { forwardDate: true }) ??
    chrono.parseDate(`next ${dateText}`, { instant: now }, { forwardDate: true }) ??
    fromUnixTime(0)

  if (remindAt <= now) {
    return {
      content: FAILED,
      reminders,
    }
  }

  if (isLongerThan(content, MAX_CONTENT_LENGTH)) {
    return {
      content: `リマインダの文は${MAX_CONTENT_LENGTH}文字までです…\n短くしてからもう一度試してください！`,
      reminders,
    }
  }
  if (
    reminders.filter(({ eventPubkey }) => eventPubkey === event.pubkey).length >=
    MAX_REMINDERS_PER_USER
  ) {
    return {
      content: `リマインダは1人${MAX_REMINDERS_PER_USER}件までです…\n「remind list」で確認して、いらないものを「remind del」で消してください！`,
      reminders,
    }
  }
  if (reminders.length >= MAX_REMINDERS) {
    return { content: 'リマインダがいっぱいで登録できませんでした…', reminders }
  }

  return {
    content: `${format(remindAt, 'yyyy-MM-dd HH:mm')}になったらお知らせします！`,
    reminders: [
      ...reminders,
      {
        remindAt: remindAt.getTime(),
        eventId: event.id,
        eventPubkey: event.pubkey,
        eventKind: event.kind,
        eventTags: event.tags.filter((tag) => tag[0] === 'e'),
        content,
      },
    ],
  }
}

/** 長い文でも、上限を超えたところで数えるのをやめる。 */
function isLongerThan(text: string, limit: number): boolean {
  const counted = Iterator.from(graphemes.segment(text)).take(limit + 1)
  return counted.toArray().length > limit
}

function decodeEventId(value: string): string {
  if (!nip19.BECH32_REGEX.test(value)) {
    return value
  }
  const decoded = decodeBech32(value)
  if (typeof decoded !== 'string') {
    throw new Error('note IDの形式が不正です')
  }
  return decoded
}

function decodeBech32(value: string): unknown {
  try {
    return nip19.decode(value).data
  } catch {
    // 元のerrorには入力された文が入っているので、引き継がない
    return undefined
  }
}

function encodeNote(eventId: string): string {
  if (!/^[0-9a-f]{64}$/i.test(eventId)) {
    throw new Error('note IDの形式が不正です')
  }
  return nip19.noteEncode(eventId)
}
