import * as fs from 'node:fs'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { parseLegacyMemory } from '@/adapters/file-memory-store.js'
import {
  type BotState,
  createDefaultSystemState,
  createDefaultUserState,
  type Entry,
  hasUserRecord,
  normalizeSystemState,
  normalizeUserState,
  type Reminder,
  type RepeatingReminder,
  type UserState,
} from '@/core/state.js'
import type { MemoryStore } from '@/ports/memory-store.js'

/** 前の版は、知らない表に触らない。表を足すだけなら上げなくてよい（上げると前の版が起動しない）。 */
const SCHEMA_VERSION = 1
/** metaに置くので、表の形もschema versionも変わらず、前の版でもそのまま読める。 */
const HANDLED_EVENTS_KEY = 'handled_events'
/** 最後に保存した時刻（秒）。戻したバックアップが、いつまでの記録かを見分ける。 */
const SAVED_AT_KEY = 'saved_at'

/** 空文字・:memory:・file: URIはSQLiteが一時DBやURIとして扱い、再起動で中身が残らない。 */
export function isNonPersistentSqlitePath(value: string): boolean {
  const normalized = value.trim()
  return normalized.length === 0 || normalized === ':memory:' || normalized.startsWith('file:')
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS system_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  himawari_date REAL NOT NULL,
  himawari_url TEXT NOT NULL,
  currency_update_at REAL NOT NULL,
  btc2usd REAL NOT NULL,
  btc2jpy REAL NOT NULL,
  usd2jpy REAL NOT NULL,
  response_timer REAL NOT NULL,
  status_timer REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  remind_at REAL NOT NULL,
  event_id TEXT NOT NULL,
  event_pubkey TEXT NOT NULL,
  event_kind INTEGER NOT NULL,
  event_tags TEXT NOT NULL,
  content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  pubkey TEXT PRIMARY KEY,
  counter REAL NOT NULL,
  failed_timer REAL NOT NULL,
  info_timer REAL NOT NULL,
  last_login_time REAL,
  consecutive_login_count REAL,
  total_login_count REAL
);
CREATE TABLE IF NOT EXISTS repeating_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  weekdays TEXT NOT NULL,
  month_day INTEGER,
  hour INTEGER NOT NULL,
  minute INTEGER NOT NULL,
  next_at REAL NOT NULL,
  event_id TEXT NOT NULL,
  event_pubkey TEXT NOT NULL,
  event_kind INTEGER NOT NULL,
  event_tags TEXT NOT NULL,
  content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  number INTEGER NOT NULL,
  due_at REAL,
  reminded INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  event_pubkey TEXT NOT NULL,
  event_kind INTEGER NOT NULL,
  event_tags TEXT NOT NULL,
  content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS people (
  pubkey TEXT PRIMARY KEY,
  notice_shown INTEGER NOT NULL,
  last_todo INTEGER NOT NULL,
  last_memo INTEGER NOT NULL,
  last_talk_at REAL NOT NULL
);
`

interface SystemRow {
  himawari_date: number
  himawari_url: string
  currency_update_at: number
  btc2usd: number
  btc2jpy: number
  usd2jpy: number
  response_timer: number
  status_timer: number
}

interface NoteRow {
  id: number
  event_id: string
  event_pubkey: string
  event_kind: number
  event_tags: string
  content: string
}

interface ReminderRow extends NoteRow {
  remind_at: number
}

interface RepeatingReminderRow extends NoteRow {
  weekdays: string
  month_day: number | null
  hour: number
  minute: number
  next_at: number
}

interface EntryRow extends NoteRow {
  kind: string
  number: number
  due_at: number | null
  reminded: number
}

interface PersonRow {
  pubkey: string
  notice_shown: number
  last_todo: number
  last_memo: number
  last_talk_at: number
}

interface UserRow {
  pubkey: string
  counter: number
  failed_timer: number
  info_timer: number
  last_login_time: number | null
  consecutive_login_count: number | null
  total_login_count: number | null
}

type RowId = number | bigint

/** 保存してあるものと、その行のid。 */
interface SavedRows {
  reminders: ReadonlyMap<Reminder, RowId>
  repeats: ReadonlyMap<RepeatingReminder, RowId>
  entries: ReadonlyMap<Entry, RowId>
}

/**
 * BotStateをSQLiteに保存するMemoryStore。
 *
 * 初回load時にDBが未初期化で、legacyJsonFileが存在すればその内容を一度だけ取り込む。
 * 取り込み元のJSONファイルは変更・削除しない。
 */
export class SqliteMemoryStore implements MemoryStore {
  private database: DatabaseSync | undefined
  /** まだ読み書きしていなければundefined。 */
  private saved: SavedRows | undefined

  constructor(
    private readonly databaseFile: string,
    private readonly legacyJsonFile?: string
  ) {
    if (isNonPersistentSqlitePath(databaseFile)) {
      throw new Error(`stateの保存先には永続するファイルのpathが必要です: '${databaseFile}'`)
    }
    if (legacyJsonFile !== undefined && legacyJsonFile.trim().length === 0) {
      throw new Error('旧JSONのpathが空です')
    }
  }

  load(): BotState {
    const database = this.open()
    const initialized = database
      .prepare(`SELECT value FROM meta WHERE key = 'initialized_at'`)
      .get()
    if (initialized === undefined) {
      const state = this.loadInitialState()
      this.write(state, (db) => {
        db.prepare(`INSERT INTO meta (key, value) VALUES ('initialized_at', ?)`).run(
          new Date().toISOString()
        )
        if (state.importedFrom !== undefined) {
          db.prepare(`INSERT INTO meta (key, value) VALUES ('imported_from', ?)`).run(
            state.importedFrom
          )
        }
      })
    }
    return this.read()
  }

  save(state: BotState): void {
    const now = Math.floor(Date.now() / 1_000)
    this.saveUsed(state, now, (database) => writeMeta(database, SAVED_AT_KEY, String(now)))
  }

  /** 最後に保存した時刻を進めずに保存する。戻したバックアップを、botを起動する前に直すときに使う。 */
  saveKeepingTime(state: BotState): void {
    this.saveUsed(state, Math.floor(Date.now() / 1_000))
  }

  private saveUsed(state: BotState, now: number, extra?: (database: DatabaseSync) => void): void {
    this.write(
      {
        ...state,
        users: new Map([...state.users].filter(([, user]) => hasUserRecord(user, now))),
      },
      extra
    )
  }

  /** 最後に保存した時刻（秒）。前の版のものや、旧JSONを取り込んだだけのものにはない。 */
  savedAt(): number | undefined {
    const row = this.open().prepare('SELECT value FROM meta WHERE key = ?').get(SAVED_AT_KEY) as
      | { value: string }
      | undefined
    return row === undefined ? undefined : Number(row.value)
  }

  close(): void {
    this.saved = undefined
    this.database?.close()
    this.database = undefined
  }

  private open(): DatabaseSync {
    if (this.database !== undefined) {
      return this.database
    }
    fs.mkdirSync(path.dirname(this.databaseFile), { recursive: true })
    const database = new DatabaseSync(this.databaseFile)
    try {
      database.exec('PRAGMA journal_mode = WAL')
      database.exec('PRAGMA busy_timeout = 5000')
      const { user_version: version } = database.prepare('PRAGMA user_version').get() as {
        user_version: number
      }
      if (version > SCHEMA_VERSION) {
        throw new Error(`未対応のSQLite schema versionです: ${version} > ${SCHEMA_VERSION}`)
      }
      database.exec(SCHEMA)
      database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    } catch (error) {
      database.close()
      throw error
    }
    this.database = database
    return database
  }

  private loadInitialState(): BotState & { importedFrom?: string } {
    const emptyState = { system: createDefaultSystemState(), users: new Map<string, UserState>() }
    if (this.legacyJsonFile === undefined) {
      return emptyState
    }
    let text: string
    try {
      text = fs.readFileSync(this.legacyJsonFile, 'utf8')
    } catch (error) {
      // 無いときだけ新規に始める。権限などで読めないときは移行済みと確定させずに止める。
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return emptyState
      }
      throw error
    }
    return { ...parseLegacyMemory(text), importedFrom: path.resolve(this.legacyJsonFile) }
  }

  private read(): BotState {
    const database = this.open()
    const systemRow = database.prepare('SELECT * FROM system_state WHERE id = 1').get() as
      | SystemRow
      | undefined
    const handledEventsRow = database
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(HANDLED_EVENTS_KEY) as { value: string } | undefined
    const reminderRows = database
      .prepare('SELECT * FROM reminders ORDER BY id')
      .all() as unknown as ReminderRow[]
    const repeatRows = database
      .prepare('SELECT * FROM repeating_reminders ORDER BY id')
      .all() as unknown as RepeatingReminderRow[]
    const entryRows = database
      .prepare('SELECT * FROM entries ORDER BY id')
      .all() as unknown as EntryRow[]
    const userRows = database.prepare('SELECT * FROM users').all() as unknown as UserRow[]
    const personRows = database.prepare('SELECT * FROM people').all() as unknown as PersonRow[]

    const system = normalizeSystemState(
      systemRow === undefined
        ? {}
        : {
            himawariCache: {
              lastHimawariDate: systemRow.himawari_date,
              lastHimawariUrl: systemRow.himawari_url,
            },
            currencyData: {
              updateAt: systemRow.currency_update_at,
              btc2usd: systemRow.btc2usd,
              btc2jpy: systemRow.btc2jpy,
              usd2jpy: systemRow.usd2jpy,
            },
            responseTimer: systemRow.response_timer,
            statusTimer: systemRow.status_timer,
            handledEvents: parseHandledEvents(handledEventsRow?.value),
            reminderList: reminderRows.map((row) => ({
              remindAt: row.remind_at,
              eventId: row.event_id,
              eventPubkey: row.event_pubkey,
              eventKind: row.event_kind,
              eventTags: JSON.parse(row.event_tags) as unknown,
              content: row.content,
            })),
          }
    )

    system.repeats = repeatRows.map((row) => ({
      ...noteFields(row),
      rule:
        row.month_day === null
          ? { weekdays: [...row.weekdays].map(Number) }
          : { monthDay: row.month_day },
      hour: row.hour,
      minute: row.minute,
      nextAt: row.next_at,
    }))
    system.entries = entryRows.map((row) => ({
      ...noteFields(row),
      kind: row.kind === 'todo' ? 'todo' : 'memo',
      number: row.number,
      ...(row.due_at === null ? {} : { dueAt: row.due_at }),
      reminded: row.reminded !== 0,
    }))

    const users = new Map<string, UserState>()
    for (const row of userRows) {
      users.set(
        row.pubkey,
        normalizeUserState({
          counter: row.counter,
          failedTimer: row.failed_timer,
          infoTimer: row.info_timer,
          ...(row.last_login_time === null
            ? {}
            : {
                loginBonus: {
                  lastLoginTime: row.last_login_time,
                  consecutiveLoginCount: row.consecutive_login_count,
                  totalLoginCount: row.total_login_count,
                },
              }),
        })
      )
    }

    for (const row of personRows) {
      const user = users.get(row.pubkey) ?? createDefaultUserState()
      user.person = {
        noticeShown: row.notice_shown !== 0,
        lastTodo: row.last_todo,
        lastMemo: row.last_memo,
        lastTalkAt: row.last_talk_at,
      }
      users.set(row.pubkey, user)
    }

    this.saved = {
      reminders: withRowIds(system.reminderList, reminderRows),
      repeats: withRowIds(system.repeats, repeatRows),
      entries: withRowIds(system.entries, entryRows),
    }
    return { system, users }
  }

  private write(state: BotState, extra?: (database: DatabaseSync) => void): void {
    const database = this.open()
    database.exec('BEGIN IMMEDIATE')
    try {
      writeSystem(database, state)
      const saved: SavedRows = {
        reminders: writeReminders(database, state.system.reminderList, this.saved?.reminders),
        repeats: writeRepeats(database, state.system.repeats, this.saved?.repeats),
        entries: writeEntries(database, state.system.entries, this.saved?.entries),
      }
      writeUsers(database, state.users)
      extra?.(database)
      database.exec('COMMIT')
      this.saved = saved
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }
}

function writeSystem(database: DatabaseSync, { system }: BotState): void {
  database
    .prepare(
      `INSERT OR REPLACE INTO system_state
        (id, himawari_date, himawari_url, currency_update_at, btc2usd, btc2jpy, usd2jpy,
         response_timer, status_timer)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      system.himawariCache.lastHimawariDate,
      system.himawariCache.lastHimawariUrl,
      system.currencyData.updateAt,
      system.currencyData.btc2usd,
      system.currencyData.btc2jpy,
      system.currencyData.usd2jpy,
      system.responseTimer,
      system.statusTimer
    )
  writeMeta(database, HANDLED_EVENTS_KEY, JSON.stringify(system.handledEvents))
}

function writeMeta(database: DatabaseSync, key: string, value: string): void {
  database.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value)
}

function parseHandledEvents(value: string | undefined): unknown {
  try {
    return value === undefined ? undefined : JSON.parse(value)
  } catch {
    return undefined
  }
}

function noteFields(row: NoteRow) {
  return {
    eventId: row.event_id,
    eventPubkey: row.event_pubkey,
    eventKind: row.event_kind,
    eventTags: JSON.parse(row.event_tags) as string[][],
    content: row.content,
  }
}

function withRowIds<T>(items: readonly T[], rows: readonly { id: number }[]): Map<T, RowId> {
  return new Map(items.map((item, index) => [item, rows[index]!.id]))
}

/** 増えたものと消えたものだけを書く。作ったあとは書き換えないので、同じobjectなら同じ内容。 */
function writeRows<T>(
  database: DatabaseSync,
  table: 'reminders' | 'repeating_reminders' | 'entries',
  items: readonly T[],
  saved: ReadonlyMap<T, RowId> | undefined,
  insert: (item: T) => RowId
): Map<T, RowId> {
  if (saved === undefined) {
    database.exec(`DELETE FROM ${table}`)
  } else {
    const current = new Set(items)
    const remove = database.prepare(`DELETE FROM ${table} WHERE id = ?`)
    for (const [item, id] of saved) {
      if (!current.has(item)) remove.run(id)
    }
  }
  return new Map(items.map((item) => [item, saved?.get(item) ?? insert(item)]))
}

function writeReminders(
  database: DatabaseSync,
  reminders: readonly Reminder[],
  saved: ReadonlyMap<Reminder, RowId> | undefined
): Map<Reminder, RowId> {
  const insert = database.prepare(
    `INSERT INTO reminders (remind_at, event_id, event_pubkey, event_kind, event_tags, content)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
  return writeRows(
    database,
    'reminders',
    reminders,
    saved,
    (reminder) =>
      insert.run(
        reminder.remindAt,
        reminder.eventId,
        reminder.eventPubkey,
        reminder.eventKind,
        JSON.stringify(reminder.eventTags),
        reminder.content
      ).lastInsertRowid
  )
}

function writeRepeats(
  database: DatabaseSync,
  repeats: readonly RepeatingReminder[],
  saved: ReadonlyMap<RepeatingReminder, RowId> | undefined
): Map<RepeatingReminder, RowId> {
  const insert = database.prepare(
    `INSERT INTO repeating_reminders
      (weekdays, month_day, hour, minute, next_at,
       event_id, event_pubkey, event_kind, event_tags, content)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  return writeRows(
    database,
    'repeating_reminders',
    repeats,
    saved,
    (repeat) =>
      insert.run(
        (repeat.rule.weekdays ?? []).join(''),
        repeat.rule.monthDay ?? null,
        repeat.hour,
        repeat.minute,
        repeat.nextAt,
        repeat.eventId,
        repeat.eventPubkey,
        repeat.eventKind,
        JSON.stringify(repeat.eventTags),
        repeat.content
      ).lastInsertRowid
  )
}

function writeEntries(
  database: DatabaseSync,
  entries: readonly Entry[],
  saved: ReadonlyMap<Entry, RowId> | undefined
): Map<Entry, RowId> {
  const insert = database.prepare(
    `INSERT INTO entries
      (kind, number, due_at, reminded, event_id, event_pubkey, event_kind, event_tags, content)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
  return writeRows(
    database,
    'entries',
    entries,
    saved,
    (entry) =>
      insert.run(
        entry.kind,
        entry.number,
        entry.dueAt ?? null,
        entry.reminded ? 1 : 0,
        entry.eventId,
        entry.eventPubkey,
        entry.eventKind,
        JSON.stringify(entry.eventTags),
        entry.content
      ).lastInsertRowid
  )
}

function writeUsers(database: DatabaseSync, users: Map<string, UserState>): void {
  database.exec('DELETE FROM users')
  database.exec('DELETE FROM people')
  const insertPerson = database.prepare(
    `INSERT INTO people (pubkey, notice_shown, last_todo, last_memo, last_talk_at)
     VALUES (?, ?, ?, ?, ?)`
  )
  const insert = database.prepare(
    `INSERT INTO users
      (pubkey, counter, failed_timer, info_timer,
       last_login_time, consecutive_login_count, total_login_count)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
  for (const [pubkey, user] of users) {
    insert.run(
      pubkey,
      user.counter,
      user.failedTimer,
      user.infoTimer,
      user.loginBonus?.lastLoginTime ?? null,
      user.loginBonus?.consecutiveLoginCount ?? null,
      user.loginBonus?.totalLoginCount ?? null
    )
    if (user.person !== undefined) {
      const { noticeShown, lastTodo, lastMemo, lastTalkAt } = user.person
      insertPerson.run(pubkey, noticeShown ? 1 : 0, lastTodo, lastMemo, lastTalkAt)
    }
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}
