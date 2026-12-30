import * as fs from 'node:fs'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { parseLegacyMemory } from '@/adapters/file-memory-store.js'
import {
  type BotState,
  createDefaultSystemState,
  hasUserRecord,
  normalizeSystemState,
  normalizeUserState,
  type Reminder,
  type UserState,
} from '@/core/state.js'
import type { MemoryStore } from '@/ports/memory-store.js'

const SCHEMA_VERSION = 1
/** metaに置くので、表の形もschema versionも変わらず、前の版でもそのまま読める。 */
const HANDLED_EVENTS_KEY = 'handled_events'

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

interface ReminderRow {
  id: number
  remind_at: number
  event_id: string
  event_pubkey: string
  event_kind: number
  event_tags: string
  content: string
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

/**
 * BotStateをSQLiteに保存するMemoryStore。
 *
 * 初回load時にDBが未初期化で、legacyJsonFileが存在すればその内容を一度だけ取り込む。
 * 取り込み元のJSONファイルは変更・削除しない。
 */
export class SqliteMemoryStore implements MemoryStore {
  private database: DatabaseSync | undefined
  /** 保存してある予定と、その行のid。まだ読み書きしていなければundefined。 */
  private savedReminders: ReadonlyMap<Reminder, number | bigint> | undefined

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
    this.write({
      ...state,
      users: new Map([...state.users].filter(([, user]) => hasUserRecord(user, now))),
    })
  }

  close(): void {
    this.savedReminders = undefined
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
    const userRows = database.prepare('SELECT * FROM users').all() as unknown as UserRow[]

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

    this.savedReminders = new Map(
      system.reminderList.map((reminder, index) => [reminder, reminderRows[index]!.id])
    )
    return { system, users }
  }

  private write(state: BotState, extra?: (database: DatabaseSync) => void): void {
    const database = this.open()
    database.exec('BEGIN IMMEDIATE')
    try {
      writeSystem(database, state)
      const savedReminders = writeReminders(
        database,
        state.system.reminderList,
        this.savedReminders
      )
      writeUsers(database, state.users)
      extra?.(database)
      database.exec('COMMIT')
      this.savedReminders = savedReminders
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
  database
    .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    .run(HANDLED_EVENTS_KEY, JSON.stringify(system.handledEvents))
}

function parseHandledEvents(value: string | undefined): unknown {
  try {
    return value === undefined ? undefined : JSON.parse(value)
  } catch {
    return undefined
  }
}

/** 増えた予定と消えた予定だけを書く。予定は作ったあと書き換えないので、同じobjectなら同じ内容。 */
function writeReminders(
  database: DatabaseSync,
  reminders: readonly Reminder[],
  saved: ReadonlyMap<Reminder, number | bigint> | undefined
): Map<Reminder, number | bigint> {
  if (saved === undefined) {
    database.exec('DELETE FROM reminders')
  } else {
    const current = new Set(reminders)
    const remove = database.prepare('DELETE FROM reminders WHERE id = ?')
    for (const [reminder, id] of saved) {
      if (!current.has(reminder)) remove.run(id)
    }
  }
  const insert = database.prepare(
    `INSERT INTO reminders (remind_at, event_id, event_pubkey, event_kind, event_tags, content)
     VALUES (?, ?, ?, ?, ?, ?)`
  )
  const result = new Map<Reminder, number | bigint>()
  for (const reminder of reminders) {
    const id =
      saved?.get(reminder) ??
      insert.run(
        reminder.remindAt,
        reminder.eventId,
        reminder.eventPubkey,
        reminder.eventKind,
        JSON.stringify(reminder.eventTags),
        reminder.content
      ).lastInsertRowid
    result.set(reminder, id)
  }
  return result
}

function writeUsers(database: DatabaseSync, users: Map<string, UserState>): void {
  database.exec('DELETE FROM users')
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
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}
