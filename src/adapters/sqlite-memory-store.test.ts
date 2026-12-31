import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'

import { SqliteMemoryStore } from '@/adapters/sqlite-memory-store.js'
import {
  type BotState,
  createDefaultSystemState,
  createDefaultUserState,
  hasUserRecord,
} from '@/core/state.js'

const legacyFixture = fileURLToPath(new URL('fixtures/legacy-memory.json', import.meta.url))

const NOTE = {
  eventId: 'event',
  eventPubkey: 'author',
  eventKind: 42,
  eventTags: [['e', 'root', '', 'root']],
}

const directories: string[] = []
const stores: SqliteMemoryStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) {
    store.close()
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('SqliteMemoryStore', () => {
  it('JSONが無ければ既定stateで初期化する', () => {
    const directory = temporaryDirectory()
    const store = openStore(join(directory, 'memory.sqlite'), join(directory, 'missing.json'))

    assert.deepEqual(store.load(), { system: createDefaultSystemState(), users: new Map() })
    assert.equal(readMeta(join(directory, 'memory.sqlite'), 'imported_from'), undefined)
  })

  it('stateをround-tripする', () => {
    const file = join(temporaryDirectory(), 'memory.sqlite')
    const state: BotState = {
      system: {
        ...createDefaultSystemState(),
        himawariCache: { lastHimawariDate: 1.5, lastHimawariUrl: 'https://example.com/h.png' },
        currencyData: { updateAt: 2, btc2usd: 3.25, btc2jpy: 4, usd2jpy: 150.5 },
        responseTimer: 5,
        statusTimer: 6,
        reminderList: [
          {
            remindAt: 7,
            eventId: 'event',
            eventPubkey: 'author',
            eventKind: 1,
            eventTags: [
              ['e', 'root', '', 'root'],
              ['p', 'author'],
            ],
            content: 'remind me',
          },
        ],
        repeats: [
          {
            ...NOTE,
            rule: { weekdays: [1, 4] },
            hour: 8,
            minute: 30,
            nextAt: 11,
            content: 'r',
          },
          {
            ...NOTE,
            rule: { monthDay: 31 },
            hour: 0,
            minute: 0,
            nextAt: 12,
            content: '',
          },
        ],
        entries: [
          { ...NOTE, kind: 'todo', number: 4, dueAt: 13, reminded: true, content: 'a\nb' },
          { ...NOTE, kind: 'memo', number: 1, reminded: false, content: 'メモ' },
        ],
      },
      users: new Map([
        ['plain', { ...createDefaultUserState(), counter: 2 }],
        [
          'person',
          {
            ...createDefaultUserState(),
            person: { noticeShown: true, lastTodo: 4, lastMemo: 1, lastTalkAt: 14 },
          },
        ],
        [
          'bonus',
          {
            counter: 1,
            failedTimer: 8,
            infoTimer: 9,
            loginBonus: { lastLoginTime: 10, consecutiveLoginCount: 3, totalLoginCount: 12 },
          },
        ],
      ]),
    }

    const writer = openStore(file)
    writer.load()
    writer.save(state)
    writer.close()

    assert.deepEqual(openStore(file).load(), state)
  })

  it('前の版が利用者の表を書き直しても、todoの番号とお知らせ済みの印は残る', () => {
    const file = join(temporaryDirectory(), 'memory.sqlite')
    const person = { noticeShown: true, lastTodo: 4, lastMemo: 1, lastTalkAt: 14 }
    const store = openStore(file)
    const state = store.load()
    state.users.set('person', { ...createDefaultUserState(), person })
    store.save(state)
    store.close()
    const database = new DatabaseSync(file)
    assert.deepEqual({ ...database.prepare('PRAGMA user_version').get() }, { user_version: 1 })
    database.exec('DELETE FROM users')
    database.close()

    const reopened = openStore(file)
    const loaded = reopened.load()
    assert.deepEqual(loaded.users.get('person'), { ...createDefaultUserState(), person })
    delete loaded.users.get('person')!.person
    reopened.save(loaded)
    reopened.close()
    assert.equal(openStore(file).load().users.size, 0)
  })

  it('記録のない利用者は保存せず、待ち時間の残る利用者は保存する', () => {
    const file = join(temporaryDirectory(), 'memory.sqlite')
    const now = Math.floor(Date.now() / 1_000)
    const user = createDefaultUserState()
    const store = openStore(file)
    const state = store.load()
    state.users = new Map([
      ['empty', user],
      ['expired', { ...user, infoTimer: now - 600, failedTimer: now - 300 }],
      ['info', { ...user, infoTimer: now - 500 }],
      ['failed', { ...user, failedTimer: now - 200 }],
      ['counter', { ...user, counter: 1 }],
    ])
    store.save(state)
    store.close()
    assert.deepEqual([...openStore(file).load().users.keys()], ['info', 'failed', 'counter'])
  })

  it('予定は増えたものと消えたものだけを書き、順番を保つ', () => {
    const file = join(temporaryDirectory(), 'memory.sqlite')
    const reminder = (content: string) => ({
      remindAt: 1,
      eventId: 'event',
      eventPubkey: 'author',
      eventKind: 1,
      eventTags: [],
      content,
    })
    const store = openStore(file)
    const state = store.load()
    const [a, b, c] = [reminder('a'), reminder('b'), reminder('c')]
    state.system.reminderList = [a, b]
    store.save(state)
    const observer = new DatabaseSync(file)
    const rows = () =>
      observer
        .prepare('SELECT id, content FROM reminders ORDER BY id')
        .all()
        .map(({ id, content }) => `${String(id)}${String(content)}`)
    assert.deepEqual(rows(), ['1a', '2b'])
    state.system.reminderList = [b, c]
    store.save(state)
    assert.deepEqual(rows(), ['2b', '3c'])

    // 保存に失敗したら、次の保存で書き直す
    observer.exec(`CREATE TRIGGER failure BEFORE INSERT ON users
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
    state.users.set('user', { ...createDefaultUserState(), counter: 1 })
    state.system.reminderList = [c, a]
    assert.throws(() => store.save(state), /injected failure/)
    assert.deepEqual(rows(), ['2b', '3c'])
    observer.exec('DROP TRIGGER failure')
    store.save(state)
    assert.deepEqual(rows(), ['3c', '4a'])
    observer.close()
    store.close()

    const reopened = openStore(file)
    const loaded = reopened.load()
    loaded.system.reminderList = loaded.system.reminderList.slice(1)
    reopened.save(loaded)
    reopened.close()
    assert.deepEqual(
      openStore(file)
        .load()
        .system.reminderList.map(({ content }) => content),
      ['a']
    )
  })

  it('答え終えたeventの記録を保存し、読めない記録は空にする', () => {
    const file = join(temporaryDirectory(), 'memory.sqlite')
    const store = openStore(file)
    const state = store.load()
    state.system.handledEvents = [{ key: 'event', createdAt: 5 }]
    store.save(state)
    store.close()
    const reopened = openStore(file)
    assert.deepEqual(reopened.load(), state)
    reopened.close()

    const database = new DatabaseSync(file)
    database.exec("UPDATE meta SET value = '{' WHERE key = 'handled_events'")
    database.close()
    assert.deepEqual(openStore(file).load().system.handledEvents, [])
  })

  it('JSONを一度だけ取り込み、二回目以降は再取り込みしない', () => {
    const directory = temporaryDirectory()
    const databaseFile = join(directory, 'memory.sqlite')
    const jsonFile = join(directory, 'memory.json')
    writeFileSync(
      jsonFile,
      JSON.stringify([
        ['_', { statusTimer: 10 }],
        ['pubkey', { counter: 3 }],
      ])
    )

    const first = openStore(databaseFile, jsonFile)
    const imported = first.load()
    assert.equal(imported.system.statusTimer, 10)
    assert.deepEqual(imported.users.get('pubkey'), { ...createDefaultUserState(), counter: 3 })
    first.close()
    assert.equal(readMeta(databaseFile, 'imported_from'), jsonFile)

    writeFileSync(jsonFile, JSON.stringify([['other', { counter: 99 }]]))
    const reloaded = openStore(databaseFile, jsonFile).load()

    assert.deepEqual(reloaded, imported)
  })
  it('保存した時刻を残し、旧JSONの取り込みでは残さない', () => {
    const file = join(temporaryDirectory(), 'memory.sqlite')
    const store = openStore(file, legacyFixture)
    const state = store.load()
    assert.equal(store.savedAt(), undefined)

    const before = Math.floor(Date.now() / 1_000)
    store.save(state)
    const savedAt = store.savedAt() ?? 0
    assert.ok(savedAt >= before && savedAt <= Date.now() / 1_000)
    store.close()
    assert.equal(openStore(file).savedAt(), savedAt)
  })

  it('旧形式のJSON fixtureの値を欠落なく取り込み、再起動後も同じ値を読む', () => {
    const directory = temporaryDirectory()
    const databaseFile = join(directory, 'memory.sqlite')
    const jsonFile = join(directory, 'memory.json')
    copyFileSync(legacyFixture, jsonFile)

    const first = openStore(databaseFile, jsonFile)
    const imported = first.load()
    first.close()
    assertLegacyFixtureState(imported)

    const restarted = openStore(databaseFile, jsonFile)
    const reloaded = restarted.load()
    assertLegacyFixtureState(reloaded)
    restarted.save(reloaded)
    restarted.close()

    // 保存し直しても、記録のある利用者とそのほかのstateは変わらない
    const saved = openStore(databaseFile).load()
    const now = Math.floor(Date.now() / 1_000)
    assert.deepEqual(saved.system, imported.system)
    assert.deepEqual(
      saved.users,
      new Map([...imported.users].filter(([, user]) => hasUserRecord(user, now)))
    )
    assert.equal(saved.users.size, 8)
  })

  it('末尾に空白のあるJSONのpathを原文のまま読む', () => {
    const directory = temporaryDirectory()
    const jsonFile = join(directory, 'memory.json ')
    writeFileSync(jsonFile, JSON.stringify([['pubkey', { counter: 5 }]]))
    writeFileSync(join(directory, 'memory.json'), JSON.stringify([]))

    const store = openStore(join(directory, 'memory.sqlite '), jsonFile)
    assert.deepEqual(store.load().users.get('pubkey'), { ...createDefaultUserState(), counter: 5 })
    assert.equal(readMeta(join(directory, 'memory.sqlite '), 'imported_from'), jsonFile)
  })

  it('初回取り込みの完了記録で失敗しても、再起動で最初から取り込み直す', () => {
    const directory = temporaryDirectory()
    const databaseFile = join(directory, 'memory.sqlite')
    const jsonFile = join(directory, 'memory.json')
    copyFileSync(legacyFixture, jsonFile)

    const database = new DatabaseSync(databaseFile)
    database.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TRIGGER inject_failure BEFORE INSERT ON meta WHEN NEW.key = 'initialized_at'
      BEGIN SELECT RAISE(ABORT, 'injected marker failure'); END`)
    database.close()

    assert.throws(() => openStore(databaseFile, jsonFile).load(), /injected marker failure/)
    stores.splice(0).forEach((store) => store.close())
    assert.equal(readMeta(databaseFile, 'initialized_at'), undefined)
    assert.equal(countRows(databaseFile, 'users'), 0)
    assert.equal(countRows(databaseFile, 'reminders'), 0)

    const repair = new DatabaseSync(databaseFile)
    repair.exec('DROP TRIGGER inject_failure')
    repair.close()

    const recovered = openStore(databaseFile, jsonFile).load()
    assertLegacyFixtureState(recovered)
    assert.equal(readMeta(databaseFile, 'imported_from'), jsonFile)
  })

  it('保存の途中で失敗したら、再オープン後も前の状態が残る', () => {
    const databaseFile = join(temporaryDirectory(), 'memory.sqlite')
    const store = openStore(databaseFile)
    const state = store.load()
    state.users.set('kept', { ...createDefaultUserState(), counter: 1 })
    store.save(state)
    store.close()

    const database = new DatabaseSync(databaseFile)
    database.exec(`CREATE TRIGGER inject_failure BEFORE INSERT ON users WHEN NEW.pubkey = 'boom'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END`)
    database.close()

    const writer = openStore(databaseFile)
    const next = writer.load()
    next.system.statusTimer = 99
    next.users.set('kept', { ...createDefaultUserState(), counter: 2 })
    next.users.set('boom', { ...createDefaultUserState(), counter: 1 })
    assert.throws(() => writer.save(next), /injected failure/)
    writer.close()

    const reopened = openStore(databaseFile).load()
    assert.equal(reopened.system.statusTimer, 0)
    assert.deepEqual([...reopened.users], [['kept', { ...createDefaultUserState(), counter: 1 }]])
  })

  it('一時DBになるpathを拒否し、読めない旧JSONは新規初期化しない', () => {
    for (const value of ['', ' ', ':memory:', 'file::memory:']) {
      assert.throws(() => new SqliteMemoryStore(value), /永続するファイル/)
    }

    const directory = temporaryDirectory()
    const databaseFile = join(directory, 'memory.sqlite')
    const unreadable = join(directory, 'memory.json')
    mkdirSync(unreadable)
    assert.throws(() => openStore(databaseFile, unreadable).load(), { code: 'EISDIR' })
    assert.equal(readMeta(databaseFile, 'initialized_at'), undefined)
  })
})

function assertLegacyFixtureState(state: BotState): void {
  assert.deepEqual(state.system.himawariCache, {
    lastHimawariDate: 1_700_003_000,
    lastHimawariUrl: 'https://example.com/himawari/dummy.png',
  })
  assert.deepEqual(state.system.currencyData, {
    updateAt: 1_700_003_100,
    btc2usd: 12_345.678,
    btc2jpy: 1_234_567.89,
    usd2jpy: 0.5,
  })
  assert.equal(state.system.schemaVersion, 1)
  assert.equal(state.system.responseTimer, 1_700_003_200)
  assert.equal(state.system.statusTimer, 1_700_003_300)

  const reminders = state.system.reminderList
  assert.equal(reminders.length, 10)
  // 旧形式: eventKind/eventTags/contentが無い。16桁のミリ秒時刻も精度を落とさない
  assert.deepEqual(reminders[2], {
    remindAt: 8_000_000_000_000_000,
    eventId: fixtureHash('event:r3'),
    eventPubkey: fixtureHash('user:3'),
    eventKind: 1,
    eventTags: [],
    content: '',
  })
  assert.equal(reminders[1]?.remindAt, 170_000_000_012_345)
  assert.equal(reminders[3]?.content, 'ダミーのリマインド本文その一')
  assert.deepEqual(reminders[8]?.eventTags, [
    ['e', fixtureHash('event:root9'), 'wss://relay.example.com', 'root', fixtureHash('user:10')],
    ['e', fixtureHash('event:reply9'), 'wss://relay.example.com', 'reply', fixtureHash('user:11')],
  ])
  // nullは既定値になる
  assert.deepEqual(reminders[9], {
    remindAt: 1_700_000_700_000,
    eventId: fixtureHash('event:r10'),
    eventPubkey: fixtureHash('user:12'),
    eventKind: 1,
    eventTags: [],
    content: '',
  })

  assert.equal(state.users.size, 13)
  assert.deepEqual(state.users.get(fixtureHash('user:0')), createDefaultUserState())
  assert.deepEqual(state.users.get(fixtureHash('user:4')), {
    ...createDefaultUserState(),
    loginBonus: { lastLoginTime: 1_700_001_600, consecutiveLoginCount: 1, totalLoginCount: 1 },
  })
  assert.deepEqual(state.users.get(fixtureHash('user:5')), {
    counter: 2,
    failedTimer: 1_700_001_700,
    infoTimer: 1_700_001_800,
    loginBonus: { lastLoginTime: 1_700_001_900, consecutiveLoginCount: 123, totalLoginCount: 1234 },
  })
  assert.deepEqual(state.users.get(fixtureHash('user:12')), {
    ...createDefaultUserState(),
    failedTimer: 1_700_002_700,
  })
  assert.equal([...state.users.values()].filter((user) => user.loginBonus !== undefined).length, 7)
}

function fixtureHash(label: string): string {
  return createHash('sha256').update(`823chan-fixture:${label}`).digest('hex')
}

function openStore(databaseFile: string, legacyJsonFile?: string): SqliteMemoryStore {
  const store = new SqliteMemoryStore(databaseFile, legacyJsonFile)
  stores.push(store)
  return store
}

function readMeta(databaseFile: string, key: string): string | undefined {
  const database = new DatabaseSync(databaseFile)
  try {
    const row = database.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row?.value
  } finally {
    database.close()
  }
}

function countRows(databaseFile: string, table: 'users' | 'reminders'): number {
  const database = new DatabaseSync(databaseFile)
  try {
    const row = database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
      count: number
    }
    return row.count
  } finally {
    database.close()
  }
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), '823chan-sqlite-'))
  directories.push(directory)
  return directory
}
