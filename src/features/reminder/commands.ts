import { format } from 'date-fns'
import * as nip19 from 'nostr-tools/nip19'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import {
  containsSecretKey,
  SECRET_KEY_WARNING,
  toHalfWidth,
  withoutCalls,
} from '@/core/note-text.js'
import type { PersonalDataSource } from '@/core/personal-data.js'
import type { Reminder } from '@/core/state.js'
import { readTimePhrase } from '@/features/reminder/japanese-time.js'
import { formatReminderTime, readReminderRequest } from '@/features/reminder/time.js'
import type { Logger } from '@/ports/logger.js'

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
        group: 'リマインダと暦',
        usage: 'remind <いつ>!!!<文>|list|del <イベントID>',
        description:
          'リマインダを登録・表示・削除します！ 例: remind 明日の7時!!!ゴミ出し、10分後に教えて ラーメン',
      },
      match(content) {
        return content.match(/\bremind\s(.+)/i)?.[1] ?? requestWithoutKeyword(content)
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
    content: string
    tags: string[][]
  },
  reminders: Reminder[],
  now: Date
): { content: string; reminders: Reminder[] } {
  // commandは1行だけのことがあるので、投稿の全体を見る
  if (containsSecretKey(event.content)) {
    return { content: SECRET_KEY_WARNING, reminders }
  }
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

  const deleteMatch = /^del\s+(\S+)/i.exec(toHalfWidth(command))
  if (deleteMatch !== null) {
    const eventId = decodeEventId(deleteMatch[1])
    if (eventId === undefined) {
      return {
        content:
          'どのリマインダか読み取れませんでした…\n' +
          '「remind list」に出てくる nostr:note1… をつけて「remind del nostr:note1…」と書いてください！',
        reminders,
      }
    }
    const remaining = reminders.filter(
      (reminder) => !(reminder.eventPubkey === event.pubkey && reminder.eventId === eventId)
    )
    return {
      content:
        remaining.length === reminders.length
          ? 'そのノートに、あなたのリマインダは見つかりませんでした…\n「remind list」で確認してください！'
          : `指定されたノート( nostr:${nip19.noteEncode(
              eventId
            )} )宛てにあなたが作成した通知を全て削除しました！`,
      reminders: remaining.length === reminders.length ? reminders : remaining,
    }
  }

  const { reading, content } = readReminderRequest(command, now)
  if (reading.status === 'unclear') {
    return { content: reading.hint, reminders }
  }
  if (reading.status === 'past') {
    return {
      content: `${formatReminderTime(reading.at)} はもう過ぎています…\nこれから来る日時で書いてください！`,
      reminders,
    }
  }
  const remindAt = reading.at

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
    content: `${formatReminderTime(remindAt)}になったらお知らせします！`,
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

/** note1…、nevent1…、64桁のhexからevent IDを読む。 */
function decodeEventId(value: string): string | undefined {
  const text = value.replace(/^nostr:/i, '').toLowerCase()
  if (/^[0-9a-f]{64}$/.test(text)) {
    return text
  }
  try {
    const decoded = nip19.decode(text)
    if (decoded.type === 'note') return decoded.data
    return decoded.type === 'nevent' ? decoded.data.id : undefined
  } catch {
    return undefined
  }
}

/** 「10分後に教えて ラーメン」。時刻か「N分後」で始まり、すぐ「に教えて」と続くものだけ。 */
function requestWithoutKeyword(content: string): string | null {
  const request = withoutCalls(content).replace(/\s+/g, (space) =>
    space.includes('\n') ? ' ' : space
  )
  const phrase = readTimePhrase(request)
  const hasTime = phrase?.clock?.hour !== undefined || (phrase?.amounts.length ?? 0) > 0
  return phrase?.asked === true && hasTime ? request : null
}

export const reminderPersonalData: PersonalDataSource = {
  labels: ['リマインダ'],
  describe: async ({ event, system }) => {
    const { length } = system.reminderList.filter(({ eventPubkey }) => eventPubkey === event.pubkey)
    return length === 0 ? [] : [`リマインダ ${length}件`]
  },
  eraseState: ({ event, system }) => {
    const before = system.reminderList
    system.reminderList = before.filter(({ eventPubkey }) => eventPubkey !== event.pubkey)
    return () => {
      system.reminderList = before
    }
  },
}
