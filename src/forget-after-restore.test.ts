import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { ForgottenListFile } from '@/adapters/forgotten-list-file.js'
import { SqliteMemoryStore } from '@/adapters/sqlite-memory-store.js'
import { loadConfig } from '@/config/environment.js'
import { SystemClock } from '@/core/clock.js'
import { type BotState, createDefaultSystemState, createDefaultUserState } from '@/core/state.js'
import { createPersonalDataCommands } from '@/features/personal-data/commands.js'
import { personalDataSources } from '@/features/registry.js'
import { forgetAfterRestore } from '@/forget-after-restore.js'

const KEY = '0a'.repeat(32)
const ALICE = '02'.repeat(32)
const BOB = '03'.repeat(32)
/** 予定だけがある人。 */
const CAROL = '04'.repeat(32)
/** Redisにだけ記録がある人。 */
const DAVE = '05'.repeat(32)
const COPIED_AT = 1_700_000_000
const REDIS_COPIED_AT = new Date(COPIED_AT * 1_000).toISOString()

describe('バックアップから戻したあとの消し直し', () => {
  let directory: string
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), '823chan-restore-'))
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  const file = (name: string) => join(directory, name)
  const list = () => new ForgottenListFile(file('forgotten.jsonl'), KEY)
  const config = (env: NodeJS.ProcessEnv = {}) =>
    loadConfig({
      PRIVATE_KEY_HEX: '01'.repeat(32),
      FORGOTTEN_LIST_KEY: KEY,
      STATE_DB_FILE: file('memory.sqlite'),
      MEMORY_FILE: file('memory.json'),
      ...env,
    })

  /** `savedAt` に保存したことにしたstate。nullなら、保存した時刻を残さない前の版のもの。 */
  function restore(savedAt: number | null = COPIED_AT): void {
    const note = (eventPubkey: string) => ({
      eventId: 'event',
      eventPubkey,
      eventKind: 1,
      eventTags: [],
      content: '秘密の予定',
    })
    const user = () => ({
      ...createDefaultUserState(),
      counter: 3,
      loginBonus: { lastLoginTime: 1, consecutiveLoginCount: 1, totalLoginCount: 1 },
      person: { noticeShown: true, lastTodo: 1, lastMemo: 0, lastTalkAt: 0 },
    })
    const people = [ALICE, BOB, CAROL]
    const store = new SqliteMemoryStore(file('memory.sqlite'))
    store.load()
    store.save({
      system: {
        ...createDefaultSystemState(),
        reminderList: people.map((pubkey) => ({ ...note(pubkey), remindAt: 1 })),
        repeats: [ALICE, BOB].map((pubkey) => ({
          ...note(pubkey),
          rule: { weekdays: [1] },
          hour: 8,
          minute: 0,
          nextAt: 1,
        })),
        entries: [ALICE, BOB].map((pubkey) => ({
          ...note(pubkey),
          kind: 'todo',
          number: 1,
          reminded: false,
        })),
      },
      users: new Map([
        [ALICE, user()],
        [BOB, user()],
      ]),
    })
    store.close()
    const database = new DatabaseSync(file('memory.sqlite'))
    if (savedAt === null) database.exec(`DELETE FROM meta WHERE key = 'saved_at'`)
    else database.prepare(`UPDATE meta SET value = ? WHERE key = 'saved_at'`).run(String(savedAt))
    database.close()
  }

  function read(): BotState & { savedAt: number | undefined } {
    const store = new SqliteMemoryStore(file('memory.sqlite'))
    try {
      return { ...store.load(), savedAt: store.savedAt() }
    } finally {
      store.close()
    }
  }

  function holders({ system, users }: BotState): string[] {
    const notes = [...system.reminderList, ...system.repeats, ...system.entries]
    return [...new Set([...users.keys(), ...notes.map(({ eventPubkey }) => eventPubkey)])].sort()
  }

  function redis(keys: string[], broken: 'keys' | 'delete' | undefined = undefined) {
    const store = new Set(keys)
    const fail = (step: 'keys' | 'delete') => {
      if (broken === step) throw new Error('not connected')
    }
    return {
      store,
      connect: () => ({
        get: async () => null,
        set: async () => undefined,
        delete: async (removed: readonly string[]) => {
          fail('delete')
          for (const key of removed) store.delete(key)
        },
        keys: async (prefix: string) => {
          fail('keys')
          return [...store].filter((key) => key.startsWith(prefix))
        },
        close: async () => undefined,
      }),
    }
  }

  async function run(
    args: string[] = [],
    env: NodeJS.ProcessEnv = {},
    connect?: ReturnType<typeof redis>['connect']
  ) {
    const lines: string[] = []
    const logger = {
      info: (message: string) => void lines.push(message),
      error: (message: string) => void lines.push(message),
    }
    const finished = await forgetAfterRestore(args, config(env), logger, connect)
    const output = lines.join('\n')
    assert.doesNotMatch(output, /[0-9a-f]{64}|秘密/)
    return { finished, output }
  }

  it('頼みより古い写しからは、頼んだ人の記録だけを全部消し、2度目は何も変えない', async () => {
    restore()
    list().append(ALICE, COPIED_AT + 10)
    list().append(ALICE, COPIED_AT + 20)
    list().append(CAROL, COPIED_AT + 10)
    const before = read()

    const tried = await run(['--dry-run'])
    assert.match(tried.output, /名簿: 2人、読めない行 0行/)
    assert.match(tried.output, /state: 消し直す頼み 2人、そのうち記録のある人 2人/)
    assert.match(tried.output, /何も消していません/)
    assert.deepEqual(read(), before)

    const { finished, output } = await run()
    assert.equal(finished, true)
    assert.match(output, /state: 消し直す頼み 2人、そのうち記録のある人 2人\nRedis: 触って/)
    const after = read()
    assert.deepEqual(holders(after), [BOB])
    assert.deepEqual(after.users.get(BOB), before.users.get(BOB))

    const again = await run()
    assert.match(again.output, /消し直す頼み 2人、そのうち記録のある人 0人/)
    assert.deepEqual(read(), after)
  })

  it('古い名簿で動かしたあとでも、新しい名簿でやり直すと、残りの人の記録も消す', async () => {
    restore()
    list().append(ALICE, COPIED_AT + 10)
    await run()
    assert.deepEqual([holders(read()), read().savedAt], [[BOB, CAROL], COPIED_AT])
    list().append(BOB, COPIED_AT + 20)
    await run()
    assert.deepEqual(holders(read()), [CAROL])
  })

  it('写しと同じ時刻の頼みは消し、写しより前の頼みは、戻ってきた人の記録として残す', async () => {
    restore()
    list().append(ALICE, COPIED_AT)
    list().append(BOB, COPIED_AT - 1)
    await run()
    assert.deepEqual(holders(read()), [BOB, CAROL])
  })

  it('保存した時刻のない写しは、どの頼みよりも古いとみなす', async () => {
    restore(null)
    list().append(BOB, 1)
    assert.match((await run()).output, /最後に保存した日時: 記録なし/)
    assert.deepEqual(holders(read()), [ALICE, CAROL])
  })

  it('Redisは、Redisの写しの時刻で見分ける', async () => {
    restore()
    list().append(ALICE, COPIED_AT - 10)
    list().appendErased(ALICE, COPIED_AT - 10, COPIED_AT - 9)
    list().append(DAVE, COPIED_AT + 10)
    const kept = [`passport-${ALICE}`, `push-${BOB}-1`, `push-${DAVE}-999`, 'push-other']
    const { store, connect } = redis([...kept, `passport-${DAVE}`, `push-${DAVE}-4`])
    const env = { REDIS_URL: 'redis://localhost' }
    const args = [`--redis-copied-at=${REDIS_COPIED_AT}`]

    await run([...args, '--dry-run'], env, connect)
    assert.equal(store.size, 6)
    const { output } = await run(args, env, connect)
    assert.match(output, /Redis: 消し直す頼み 1人、そのうち記録のある人 1人、消せなかった人 0人/)
    assert.deepEqual([...store], kept)
    assert.match((await run(args, env, connect)).output, /Redis: .*そのうち記録のある人 0人/)
    assert.equal(holders(read()).length, 3)
  })

  it('頼みから消し終えるまでの間に写したRedisは、消し終える前のものとして消す', async () => {
    const env = { REDIS_URL: 'redis://localhost' }
    const args = [`--redis-copied-at=${REDIS_COPIED_AT}`]
    const keys = [`passport-${DAVE}`, `push-${DAVE}-1`]
    const remaining = async (at: number, erasedAt?: number) => {
      rmSync(file('forgotten.jsonl'), { force: true })
      list().append(DAVE, at)
      if (erasedAt !== undefined) list().appendErased(DAVE, at, erasedAt)
      const { store, connect } = redis(keys)
      await run(args, env, connect)
      return store.size
    }
    restore()
    assert.equal(await remaining(COPIED_AT - 1, COPIED_AT + 1), 0)
    assert.equal(await remaining(COPIED_AT - 1, COPIED_AT), 0)
    assert.equal(await remaining(COPIED_AT - 2, COPIED_AT - 1), 2)
    // 消し残した、途中で止まった、終えた時刻を書かない版の行
    assert.equal(await remaining(COPIED_AT - 1_000), 0)
  })

  it('botがRedisを消し終える前のコピーを戻しても消し、終えたあとのコピーは残す', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: COPIED_AT * 1_000 })
    const { store, connect } = redis([`passport-${ALICE}`, `push-${ALICE}-1`])
    let finishDelete = () => {}
    let deleteStarted = () => {}
    const deleting = new Promise<void>((resolve) => (deleteStarted = resolve))
    const slow = {
      ...connect(),
      delete: async (keys: readonly string[]) => {
        const finished = new Promise<void>((resolve) => (finishDelete = resolve))
        deleteStarted()
        await finished
        for (const key of keys) store.delete(key)
      },
    }
    restore()
    const memory = new SqliteMemoryStore(file('memory.sqlite'))
    const state = memory.load()
    const [forget] = createPersonalDataCommands({
      sources: personalDataSources(slow),
      logger: { info: () => undefined, error: () => undefined },
      forgottenList: list(),
    }).filter(({ name }) => name === 'forget-me')

    t.mock.timers.setTime((COPIED_AT + 10) * 1_000)
    const answered = forget!.match('わたしを忘れて はい')!.execute({
      event: { id: '', pubkey: ALICE, kind: 1, content: '', tags: [], created_at: 0, sig: '' },
      system: state.system,
      user: state.users.get(ALICE)!,
      clock: new SystemClock(),
      random: { next: () => 0 },
      reply: async () => undefined,
      react: async () => undefined,
      requestShutdown: () => undefined,
      saveState: () => memory.save(state),
    })
    await deleting
    // stateは、頼みの時刻を過ぎて見えるコピーなら、必ず消したあと
    assert.deepEqual(holders(read()), [BOB, CAROL])
    const during = [...store]
    t.mock.timers.setTime((COPIED_AT + 12) * 1_000)
    finishDelete()
    await answered
    memory.close()
    assert.deepEqual([during.length, store.size], [2, 0])

    const env = { REDIS_URL: 'redis://localhost' }
    const copiedAt = (seconds: number) => [
      `--redis-copied-at=${new Date((COPIED_AT + seconds) * 1_000).toISOString()}`,
    ]
    t.mock.timers.setTime((COPIED_AT + 100) * 1_000)
    for (const seconds of [10, 11, 12]) {
      const restored = redis(during)
      await run(copiedAt(seconds), env, restored.connect)
      assert.equal(restored.store.size, 0, `${seconds}`)
    }
    const returned = redis([`push-${ALICE}-4`])
    await run(copiedAt(13), env, returned.connect)
    assert.equal(returned.store.size, 1)
  })

  it('Redisが読めなければ何も変えず、消せなければ、もう一度動かすと続きを消す', async () => {
    restore()
    list().append(ALICE, COPIED_AT + 10)
    const env = { REDIS_URL: 'redis://localhost' }
    const args = [`--redis-copied-at=${REDIS_COPIED_AT}`]
    const keys = [`passport-${ALICE}`]
    await assert.rejects(run(args, env, redis(keys, 'keys').connect), /not connected/)
    assert.equal(holders(read()).length, 3)

    const partly = await run(args, env, redis(keys, 'delete').connect)
    assert.equal(partly.finished, false)
    assert.match(partly.output, /消せなかった人 1人[^]*もう一度動かしてください/)
    assert.deepEqual(holders(read()), [BOB, CAROL])

    const { store, connect } = redis(keys)
    assert.equal((await run(args, env, connect)).finished, true)
    assert.equal(store.size, 0)
  })

  it('鍵が違うかもしれないときは、知らせる', async () => {
    restore()
    list().append(ALICE, COPIED_AT + 10)
    const { output } = await run([], { FORGOTTEN_LIST_KEY: '0b'.repeat(32) })
    assert.match(output, /FORGOTTEN_LIST_KEY が当時と同じか/)
    assert.equal(holders(read()).length, 3)
  })

  it('Redisを戻したかどうかを、必ず書いてもらう', async () => {
    restore()
    list().append(ALICE, COPIED_AT + 10)
    const env = { REDIS_URL: 'redis://localhost' }
    const time = `--redis-copied-at=${REDIS_COPIED_AT}`
    await assert.rejects(run([], env), /どちらか1つ/)
    await assert.rejects(run([time, '--without-redis'], env), /どちらか1つ/)
    await assert.rejects(run([time]), /REDIS_URL/)
    for (const value of ['2026-01-02T03:04:05', 'yesterday', '9999-01-01T00:00:00Z']) {
      await assert.rejects(run([`--redis-copied-at=${value}`], env), /過ぎた日時/)
    }
    await assert.rejects(run(['--dryrun']), /dryrun/)
    assert.equal(holders(read()).length, 3)

    assert.match((await run(['--without-redis'], env)).output, /Redis: 触っていません/)
    assert.deepEqual(holders(read()), [BOB, CAROL])
  })

  it('stateや名簿や鍵がなければ失敗し、新しいstateを作らない', async () => {
    list().append(ALICE, 1)
    await assert.rejects(run(), /STATE_DB_FILE/)
    assert.equal(existsSync(file('memory.sqlite')), false)
    restore()
    await assert.rejects(run([], { FORGOTTEN_LIST_FILE: file('missing') }), /FORGOTTEN_LIST_FILE/)
    await assert.rejects(run([], { FORGOTTEN_LIST_KEY: '' }), /FORGOTTEN_LIST_KEY/)
  })
})
