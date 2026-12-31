import * as nip19 from 'nostr-tools/nip19'

import { defineCommand, type CommandContext, type CommandDefinition } from '@/core/command.js'
import { containsSecretKey, SECRET_KEY_WARNING } from '@/core/note-text.js'
import type { PersonalDataSource } from '@/core/personal-data.js'
import { isLongerThan, toInactiveLine, toInactiveText, toStoredText } from '@/core/plain-text.js'
import { randomItem } from '@/core/random.js'
import type { Entry, EntryKind } from '@/core/state.js'
import { type EntryRequest, readEntryRequest } from '@/features/entries/request.js'
import { readDeadline } from '@/features/reminder/deadline.js'
import { formatReminderTime } from '@/features/reminder/time.js'
import type { Logger } from '@/ports/logger.js'

const MAX_ENTRIES_PER_USER = 30
const MAX_ENTRIES = 2_000
const MAX_CONTENT_LENGTH = 200
/** これより長い投稿は、日時を読まずに断る。 */
const MAX_WRITTEN_LENGTH = 4_000
const PAGE_SIZE = 10
const MAX_LINE_LENGTH = 40

const NAMES: Readonly<Record<EntryKind, string>> = { todo: 'todo', memo: 'メモ' }
const EXAMPLES: Readonly<Record<EntryKind, string>> = {
  todo: 'todo 牛乳を買う',
  memo: 'メモ Wi-Fiの型番は〇〇',
}
const PUBLIC_NOTICE =
  '※ここへの投稿とわたしの答えは、だれでも読めます！秘密のことは書かないでください。(このお知らせは今回だけです)'
const CHEERS = ['おつかれさまでした！', 'えらい！', 'さすがです！', 'やりましたね！']

export interface EntryCommandDependencies {
  /** 投稿の終わりにあるbotの宛名を見分ける。 */
  botPublicKey: string
  logger: Logger
}

export function createEntryCommands({
  botPublicKey,
  logger,
}: EntryCommandDependencies): CommandDefinition[] {
  const define = (kind: EntryKind, usage: string, description: string) =>
    defineCommand({
      name: kind,
      help: { group: 'リマインダと暦', usage, description },
      match: (content) => readEntryRequest(content, kind, botPublicKey),
      handle: async (context, request) => {
        if (containsSecretKey(context.event.content)) {
          await context.reply(SECRET_KEY_WARNING)
          return 'handled'
        }
        const { user } = context
        const isFirst = user.person?.noticeShown !== true
        const answer = answerRequest(context, kind, request, logger)
        try {
          await context.reply(answer)
        } catch (error) {
          // 届かなかったお知らせは、次の答えにつける
          if (isFirst && user.person !== undefined) {
            user.person = { ...user.person, noticeShown: false }
            save(context, logger, () => undefined)
          }
          throw error
        }
        return 'handled'
      },
    })
  return [
    define(
      'todo',
      'todo [すること]|todo <番号> (できた|消して)',
      'することを覚えます！ 例: todo 明日18時まで 牛乳を買う'
    ),
    define(
      'memo',
      'メモ [文]|メモ <番号> [消して]|メモ 探して <言葉>',
      'メモを覚えます！ 例: メモ Wi-Fiの型番は〇〇'
    ),
  ]
}

function answerRequest(
  context: CommandContext,
  kind: EntryKind,
  request: EntryRequest,
  logger: Logger
): string {
  const { event, system } = context
  const own = system.entries
    .filter((entry) => entry.kind === kind && entry.eventPubkey === event.pubkey)
    .sort((a, b) => a.number - b.number)
  const name = NAMES[kind]
  switch (request.type) {
    case 'add':
      return add(context, kind, request.text, own, logger)
    case 'list':
      return list(kind, own, request.page)
    case 'search':
      return search(own, request.words)
    case 'which':
      return `どの${name}をどうするのか分かりませんでした…\n「${name} 1 消して」のように、番号を1つだけ書いてください！`
  }

  const entry = own.find(({ number }) => number === request.number)
  if (entry === undefined) {
    return `${name}の${request.number}番は見つかりませんでした…\n「${name}」と送ると番号が分かります！`
  }
  if (request.type === 'show') return show(entry)

  const before = system.entries
  system.entries = before.filter((other) => other !== entry)
  const saved = save(context, logger, () => {
    system.entries = before
  })
  if (!saved) return 'うまく保存できませんでした…\n少し待ってから、もう一度送ってください！'
  return request.type === 'finish'
    ? `${title(entry)}、できました🎉\n${randomItem(context.random, CHEERS)}`
    : `${title(entry)}を消しました！`
}

function add(
  context: CommandContext,
  kind: EntryKind,
  written: string,
  own: readonly Entry[],
  logger: Logger
): string {
  const { event, system, user } = context
  const name = NAMES[kind]
  const tooLong = `${name}は${MAX_CONTENT_LENGTH}文字までです…\n短くしてからもう一度送ってください！`
  if (written.length > MAX_WRITTEN_LENGTH) return tooLong

  const deadline = kind === 'todo' ? readDeadline(written, context.clock.now()) : undefined
  let dueAt: Date | undefined
  if (deadline?.status === 'found') {
    const { reading } = deadline
    if (reading.status === 'unclear') return reading.hint
    if (reading.status === 'past') {
      return `${formatReminderTime(reading.at)} はもう過ぎています…\nこれから来る日時で書いてください！`
    }
    dueAt = reading.at
  }
  const content = toStoredText(deadline?.status === 'found' ? deadline.text : written)
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(content)) {
    return `覚えることが読み取れませんでした…\n「${EXAMPLES[kind]}」のように書いてください！`
  }
  if (isLongerThan(content, MAX_CONTENT_LENGTH)) return tooLong
  if (own.length >= MAX_ENTRIES_PER_USER) {
    return `${name}は1人${MAX_ENTRIES_PER_USER}件までです…\nいらないものを「${name} <番号> 消して」で消してください！`
  }
  if (system.entries.length >= MAX_ENTRIES) return `${name}がいっぱいで覚えられませんでした…`

  const before = { entries: system.entries, person: user.person }
  const person = user.person ?? { noticeShown: false, lastTodo: 0, lastMemo: 0, lastTalkAt: 0 }
  // 番号は使い回さない。前に見た一覧の番号が、別のものを指さないようにする
  const number = (kind === 'todo' ? person.lastTodo : person.lastMemo) + 1
  const entry: Entry = {
    kind,
    number,
    content,
    ...(dueAt === undefined ? {} : { dueAt: dueAt.getTime() }),
    reminded: false,
    eventId: event.id,
    eventPubkey: event.pubkey,
    eventKind: event.kind,
    eventTags: event.tags.filter((tag) => tag[0] === 'e'),
  }
  system.entries = [...before.entries, entry]
  user.person = {
    ...person,
    noticeShown: true,
    ...(kind === 'todo' ? { lastTodo: number } : { lastMemo: number }),
  }
  const saved = save(context, logger, () => {
    system.entries = before.entries
    if (before.person === undefined) delete user.person
    else user.person = before.person
  })
  if (!saved) return 'うまく保存できませんでした…\n少し待ってから、もう一度送ってください！'

  return [
    `${title(entry)}を覚えました！`,
    ...(dueAt === undefined ? [] : [`${formatReminderTime(dueAt)} にお知らせします！`]),
    ...(deadline?.status === 'none' && deadline.mentionsTime
      ? [
          'お知らせは設定していません。いるときは「todo 明日18時まで 牛乳を買う」のように、日時を先に書いてください！',
        ]
      : []),
    ...(kind === 'memo' && content.length <= 20 && own.some((other) => matches(other, content))
      ? [`前のメモを探すときは「メモ 探して ${toInactiveLine(content, 20)}」と書いてください！`]
      : []),
    ...(person.noticeShown ? [] : [PUBLIC_NOTICE]),
  ].join('\n')
}

/** 答える前に保存する。失敗したら元に戻す。 */
function save(context: CommandContext, logger: Logger, undo: () => void): boolean {
  try {
    context.saveState()
    return true
  } catch (error) {
    undo()
    logger.error('todoとメモの保存に失敗しました', error)
    return false
  }
}

function list(kind: EntryKind, own: readonly Entry[], page: number): string {
  const name = NAMES[kind]
  if (own.length === 0) return `${name}はありません！\n「${EXAMPLES[kind]}」と送ると覚えます！`
  const pages = Math.ceil(own.length / PAGE_SIZE)
  if (page > pages) return `${name}の一覧は${pages}ページまでです…`
  const rows = own.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
  return [
    `あなたの${name}は${own.length}件です！${pages > 1 ? ` (${page}/${pages}ページ)` : ''}`,
    ...rows.map(line),
    ...(page < pages ? [`続きは「${name} 一覧 ${page + 1}」で見られます！`] : []),
    kind === 'todo'
      ? `終わったら「todo ${rows[0]!.number} できた」のように送ってください！`
      : `全部読むときは「メモ ${rows[0]!.number}」、消すときは「メモ ${rows[0]!.number} 消して」です！`,
  ].join('\n')
}

function search(own: readonly Entry[], words: string): string {
  if (words === '') return '探す言葉を書いてください！\n例: メモ 探して 型番'
  const found = own.filter((entry) => matches(entry, words))
  const word = toInactiveLine(words, 20)
  if (found.length === 0) return `「${word}」のメモは見つかりませんでした…`
  return [
    `「${word}」のメモは${found.length}件です！`,
    ...found.slice(0, PAGE_SIZE).map(line),
    ...(found.length > PAGE_SIZE
      ? [`ほかに${found.length - PAGE_SIZE}件あります。言葉を足すとしぼれます！`]
      : []),
  ].join('\n')
}

/** 書いた言葉を全部含むか。全角と半角、大文字と小文字は区別しない。 */
function matches({ content }: Entry, words: string): boolean {
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase()
  const target = normalize(content)
  return normalize(words)
    .split(/\s+/)
    .every((word) => target.includes(word))
}

function show(entry: Entry): string {
  const text = toInactiveText(entry.content)
  return [
    `${NAMES[entry.kind]} ${entry.number}番${time(entry)}`,
    text,
    // linkなどの形を変えたときは、書いた本人の投稿で元の形を見られるようにする
    ...(text === entry.content
      ? []
      : [`書いたとおりの文はこちらです！ nostr:${nip19.noteEncode(entry.eventId)}`]),
  ].join('\n')
}

function line(entry: Entry): string {
  return `${entry.number}. ${toInactiveLine(entry.content, MAX_LINE_LENGTH)}${time(entry)}`
}

function time({ dueAt, reminded }: Entry): string {
  if (dueAt === undefined) return ''
  const at = formatReminderTime(new Date(dueAt))
  return reminded ? ` (${at} お知らせ済み)` : ` (🔔${at})`
}

function title(entry: Entry): string {
  return `${NAMES[entry.kind]} ${entry.number}番「${toInactiveLine(entry.content, MAX_LINE_LENGTH)}」`
}

export const entryPersonalData: PersonalDataSource = {
  labels: ['todo', 'メモ', '番号とお知らせ済みの印'],
  describe: async ({ event, system, user }) => {
    const count = (kind: EntryKind) =>
      system.entries.filter((entry) => entry.kind === kind && entry.eventPubkey === event.pubkey)
        .length
    const [todos, memos] = [count('todo'), count('memo')]
    return [
      ...(todos === 0 ? [] : [`todo ${todos}件`]),
      ...(memos === 0 ? [] : [`メモ ${memos}件`]),
      ...(user.person === undefined ? [] : ['番号とお知らせ済みの印']),
    ]
  },
  state: {
    holders: ({ system, users }) => [
      ...system.entries.map(({ eventPubkey }) => eventPubkey),
      ...users.keys(),
    ],
    erase: ({ pubkey, system, user }) => {
      const { entries } = system
      const { person } = user
      system.entries = entries.filter(({ eventPubkey }) => eventPubkey !== pubkey)
      delete user.person
      return () => {
        system.entries = entries
        if (person !== undefined) user.person = person
      }
    },
  },
}
