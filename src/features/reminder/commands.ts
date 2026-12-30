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
import { isLongerThan, toStoredText } from '@/core/plain-text.js'
import type { Reminder, RepeatingReminder } from '@/core/state.js'
import { readTimePhrase } from '@/features/reminder/japanese-time.js'
import {
  formatRepeat,
  nextOccurrence,
  readRepeatPhrase,
  SILENT_MONTHS,
} from '@/features/reminder/repeat.js'
import { formatReminderTime, readReminderRequest } from '@/features/reminder/time.js'
import type { Logger } from '@/ports/logger.js'

/** 新しく受け付けるときの上限。すでにある予定は、超えていても残す。 */
const MAX_REMINDERS_PER_USER = 20
const MAX_REMINDERS = 2_000
/** くり返しは終わりがないので、少なくする。 */
const MAX_REPEATS_PER_USER = 5
const MAX_REPEATS = 300
/** 見た目の文字数。絵文字も1つと数える。 */
const MAX_CONTENT_LENGTH = 200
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
          'リマインダを登録・表示・削除します！ 例: remind 明日の7時!!!ゴミ出し、remind 毎週月曜の8時 ゴミ出し、10分後に教えて ラーメン',
      },
      match(content) {
        return content.match(/\bremind\s(.+)/i)?.[1] ?? requestWithoutKeyword(content)
      },
      handle: async (context, command) => {
        const { system, user } = context
        const { person, reminders, repeats } = {
          person: user.person,
          reminders: system.reminderList,
          repeats: system.repeats,
        }
        const result = executeReminderCommand(
          command,
          context.event,
          { reminders, repeats },
          context.clock.now()
        )
        let { content } = result
        if (result.reminders !== reminders || result.repeats !== repeats) {
          // 「お知らせします」と答えた予定が再起動で消えないよう、答える前に保存する
          system.reminderList = result.reminders
          system.repeats = result.repeats
          if (result.repeats.length > repeats.length) {
            user.person = {
              ...(person ?? { noticeShown: false, lastTodo: 0, lastMemo: 0 }),
              lastTalkAt: context.clock.unixTime(),
            }
          }
          try {
            context.saveState()
          } catch (error) {
            system.reminderList = reminders
            system.repeats = repeats
            if (person === undefined) delete user.person
            else user.person = person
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

interface Reminders {
  reminders: Reminder[]
  repeats: RepeatingReminder[]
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
  { reminders, repeats }: Reminders,
  now: Date
): { content: string } & Reminders {
  const answer = (content: string, changed: Partial<Reminders> = {}) => ({
    content,
    reminders,
    repeats,
    ...changed,
  })
  // commandは1行だけのことがあるので、投稿の全体を見る
  if (containsSecretKey(event.content)) return answer(SECRET_KEY_WARNING)

  if (/^list$/i.test(command)) {
    const rows = [
      ...reminders
        .filter(({ eventPubkey }) => eventPubkey === event.pubkey)
        .map(({ eventId, remindAt }) => ({ eventId, time: formatListTime(remindAt) })),
      ...repeats
        .filter(({ eventPubkey }) => eventPubkey === event.pubkey)
        .map((repeat) => ({
          eventId: repeat.eventId,
          time: `${formatRepeat(repeat)} (次は ${formatListTime(repeat.nextAt)})`,
        })),
    ].map(({ eventId, time }) => `${time} => nostr:${nip19.noteEncode(eventId)}`)
    return answer(
      rows.length === 0
        ? 'あなた宛に現在登録されている通知予定は以下の通りです！\n見つかりませんでした…'
        : `あなた宛に現在登録されている通知予定は以下の通りです！\n${rows.join('\n')}\n`
    )
  }

  const deleteMatch = /^del\s+(\S+)/i.exec(toHalfWidth(command))
  if (deleteMatch !== null) {
    const eventId = decodeEventId(deleteMatch[1])
    if (eventId === undefined) {
      return answer(
        'どのリマインダか読み取れませんでした…\n' +
          '「remind list」に出てくる nostr:note1… をつけて「remind del nostr:note1…」と書いてください！'
      )
    }
    const isKept = (item: Reminder | RepeatingReminder) =>
      !(item.eventPubkey === event.pubkey && item.eventId === eventId)
    const remaining = { reminders: reminders.filter(isKept), repeats: repeats.filter(isKept) }
    return remaining.reminders.length + remaining.repeats.length ===
      reminders.length + repeats.length
      ? answer(
          'そのノートに、あなたのリマインダは見つかりませんでした…\n「remind list」で確認してください！'
        )
      : answer(
          `指定されたノート( nostr:${nip19.noteEncode(eventId)} )宛てにあなたが作成した通知を全て削除しました！`,
          remaining
        )
  }

  const { reading, content } = readReminderRequest(command, now)
  if (reading.status === 'unclear') return answer(reading.hint)
  if (reading.status === 'past') {
    return answer(
      `${formatReminderTime(reading.at)} はもう過ぎています…\nこれから来る日時で書いてください！`
    )
  }
  if (isLongerThan(content, MAX_CONTENT_LENGTH)) {
    return answer(
      `リマインダの文は${MAX_CONTENT_LENGTH}文字までです…\n短くしてからもう一度試してください！`
    )
  }

  const note = {
    eventId: event.id,
    eventPubkey: event.pubkey,
    eventKind: event.kind,
    eventTags: event.tags.filter((tag) => tag[0] === 'e'),
  }
  const countOwn = (items: readonly { eventPubkey: string }[]) =>
    items.filter(({ eventPubkey }) => eventPubkey === event.pubkey).length

  if (reading.status === 'repeat') {
    if (countOwn(repeats) >= MAX_REPEATS_PER_USER) {
      return answer(
        `くり返しのリマインダは1人${MAX_REPEATS_PER_USER}件までです…\n「remind list」で確認して、いらないものを「remind del」で消してください！`
      )
    }
    if (repeats.length >= MAX_REPEATS) {
      return answer('くり返しのリマインダがいっぱいで登録できませんでした…')
    }
    const { rule, hour, minute } = reading
    const next = nextOccurrence({ rule, hour, minute }, now)
    return answer(
      `${formatRepeat(reading)} にお知らせします！\n` +
        `次は ${formatReminderTime(next)} です。\n` +
        `${SILENT_MONTHS}か月お話がなければ止まります。やめるときは「remind list」から消せます！`,
      {
        repeats: [
          ...repeats,
          {
            ...note,
            rule,
            hour,
            minute,
            nextAt: next.getTime(),
            content: toStoredText(content),
          },
        ],
      }
    )
  }

  if (countOwn(reminders) >= MAX_REMINDERS_PER_USER) {
    return answer(
      `リマインダは1人${MAX_REMINDERS_PER_USER}件までです…\n「remind list」で確認して、いらないものを「remind del」で消してください！`
    )
  }
  if (reminders.length >= MAX_REMINDERS) {
    return answer('リマインダがいっぱいで登録できませんでした…')
  }
  return answer(`${formatReminderTime(reading.at)}になったらお知らせします！`, {
    reminders: [...reminders, { ...note, remindAt: reading.at.getTime(), content }],
  })
}

function formatListTime(time: number): string {
  return format(new Date(time), 'yyyy-MM-dd HH:mm')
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

/** 「起こして！って言われた」。頼まれたことの話で、頼みごとではない。 */
const QUOTED = /^(?:って|とは|と(?:言|いっ|いわ|いい|いう))/

/** 「10分後に教えて ラーメン」。時刻か「N分後」で始まり、すぐ「に教えて」と続くものだけ。 */
function requestWithoutKeyword(content: string): string | null {
  const request = withoutCalls(content).replace(/\s+/g, (space) =>
    space.includes('\n') ? ' ' : space
  )
  const repeat = readRepeatPhrase(request)
  if (repeat?.asked === true && repeat.clock?.hour !== undefined) {
    return QUOTED.test(repeat.text) ? null : request
  }
  const phrase = readTimePhrase(request)
  const hasTime = phrase?.clock?.hour !== undefined || (phrase?.amounts.length ?? 0) > 0
  return phrase?.asked === true && hasTime && !QUOTED.test(phrase.text) ? request : null
}

export const reminderPersonalData: PersonalDataSource = {
  labels: ['リマインダ'],
  describe: async ({ event, system }) => {
    const isOwn = ({ eventPubkey }: { eventPubkey: string }) => eventPubkey === event.pubkey
    const single = system.reminderList.filter(isOwn).length
    const repeating = system.repeats.filter(isOwn).length
    return [
      ...(single === 0 ? [] : [`リマインダ ${single}件`]),
      ...(repeating === 0 ? [] : [`くり返しのリマインダ ${repeating}件`]),
    ]
  },
  state: {
    holders: ({ system }) =>
      [...system.reminderList, ...system.repeats].map(({ eventPubkey }) => eventPubkey),
    erase: ({ pubkey, system }) => {
      const { reminderList, repeats } = system
      system.reminderList = reminderList.filter(({ eventPubkey }) => eventPubkey !== pubkey)
      system.repeats = repeats.filter(({ eventPubkey }) => eventPubkey !== pubkey)
      return () => {
        system.reminderList = reminderList
        system.repeats = repeats
      }
    },
  },
}
