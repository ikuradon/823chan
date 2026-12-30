import * as chrono from 'chrono-node'
import { format, fromUnixTime } from 'date-fns'
import * as nip19 from 'nostr-tools/nip19'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import type { Reminder } from '@/core/state.js'

/** 日時を読む範囲の文字数。 */
const MAX_DATE_TEXT_LENGTH = 500

export function createReminderCommands(): CommandDefinition[] {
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
        const message = executeReminderCommand(
          command,
          context.event,
          context.system.reminderList,
          context.clock.now()
        )
        context.system.reminderList = message.reminders
        await context.reply(message.content)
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
  reminders: readonly Reminder[],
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
    return { content, reminders: [...reminders] }
  }

  const deleteMatch = command.match(/^del\s(.+)$/i)
  if (deleteMatch !== null) {
    const query = decodeEventId(deleteMatch[1].replace('nostr:', ''))
    const remaining = reminders.filter(
      (reminder) => !(reminder.eventPubkey === event.pubkey && reminder.eventId === query)
    )
    return {
      content: `指定されたノート( nostr:${nip19.noteEncode(
        query
      )} )宛てにあなたが作成した通知を全て削除しました！`,
      reminders: remaining,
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
      content: '正しく処理できませんでした…',
      reminders: [...reminders],
    }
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

function decodeEventId(value: string): string {
  if (!nip19.BECH32_REGEX.test(value)) {
    return value
  }
  const decoded = nip19.decode(value).data
  if (typeof decoded !== 'string') {
    throw new Error('note IDの形式が不正です')
  }
  return decoded
}
