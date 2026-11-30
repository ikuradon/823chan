import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, it } from 'node:test'

import { FileMemoryStore } from '@/adapters/file-memory-store.js'
import { SqliteMemoryStore } from '@/adapters/sqlite-memory-store.js'
import { type BotState, createDefaultSystemState, createDefaultUserState } from '@/core/state.js'

const legacyFixture = fileURLToPath(new URL('fixtures/legacy-memory.json', import.meta.url))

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
      },
      users: new Map([
        ['plain', { ...createDefaultUserState(), counter: 2 }],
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
  it('旧形式のJSON fixtureを取り込み、JSONのloadと一致したままround-tripする', () => {
    const directory = temporaryDirectory()
    const databaseFile = join(directory, 'memory.sqlite')
    const jsonFile = join(directory, 'memory.json')
    copyFileSync(legacyFixture, jsonFile)
    const expected = new FileMemoryStore(jsonFile).load()
    assert.equal(expected.users.size, 12)
    assert.equal(expected.system.reminderList.length, 9)

    const store = openStore(databaseFile, jsonFile)
    const imported = store.load()
    assert.deepStrictEqual(imported, expected)
    store.save(imported)
    store.close()

    assert.deepStrictEqual(openStore(databaseFile, jsonFile).load(), expected)
  })
})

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

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), '823chan-sqlite-'))
  directories.push(directory)
  return directory
}
