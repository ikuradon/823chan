import assert from 'node:assert/strict'
import { getUnixTime, subDays, subSeconds } from 'date-fns'
import { describe, it } from 'node:test'
import type { ScheduledTask, TaskContext, TaskFn, TaskOptions } from 'node-cron'
import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import { npubEncode } from 'nostr-tools/nip19'
import { finalizeEvent } from 'nostr-tools/pure'

import { defineCommand } from '@/core/command.js'
import {
  type BotState,
  createDefaultSystemState,
  createDefaultUserState,
  normalizeSystemState,
} from '@/core/state.js'
import {
  JOB_SCHEDULES,
  registerJobs,
  runDailyRanking,
  runHealthcheck,
  runReminderDelivery,
  type JobDependencies,
} from '@/runtime/jobs.js'
import { startBot, type ProcessController } from '@/runtime/bot.js'
import { createShutdownController, SHUTDOWN_DRAIN_TIMEOUT_MS } from '@/runtime/shutdown.js'
import { claimEvent } from '@/runtime/handled-events.js'
import { registerSubscriptions } from '@/runtime/subscriptions.js'
import { RelayPublishError } from '@/ports/relay-client.js'
import type {
  RelayClient,
  RelayConnectionState,
  RelayStatus,
  RelaySubscriptionHandlers,
} from '@/ports/relay-client.js'

describe('runtime subscriptions', () => {
  it('filter、command dispatch、EOSEを明示的に配線する', async () => {
    const relay = new FakeRelay()
    const replies: string[] = []
    const posts: string[] = []
    const state = {
      system: createDefaultSystemState(),
      users: new Map(),
    }
    registerSubscriptions({
      relay,
      reminderDeletions: { subscribe: () => ({ close: () => undefined }) },
      publisher: {
        reply: async (content) => {
          replies.push(content)
        },
        post: async (content) => {
          posts.push(content)
        },
        reaction: async () => undefined,
      },
      commands: [
        defineCommand({
          name: 'ping',
          match: (content) => content.match(/\bping\b/i),
          handle: async (context) => {
            await context.reply('pong!')
            return 'handled'
          },
        }),
      ],
      state,
      clock: {
        now: () => new Date(1_000_000),
        unixTime: () => 1_000,
      },
      random: { next: () => 0.5 },
      logger: { info: () => undefined, error: () => undefined },
      botPublicKey: 'bot',
      startedAtUnixTime: 990,
      requestShutdown: () => undefined,
      saveState: () => undefined,
    })

    assert.deepEqual(relay.subscriptions[0]?.filters, [{ kinds: [1, 42], since: 1_000 }])
    assert.deepEqual(relay.subscriptions[1]?.filters, [
      { kinds: [1, 42], '#p': ['bot'], since: 1_000 },
    ])

    await relay.subscriptions[0]?.handlers.onEvent(event({ content: '823' }))
    await relay.subscriptions[0]?.handlers.onEvent(
      event({ id: 'old-event', content: '823', created_at: 939 })
    )
    await relay.subscriptions[1]?.handlers.onEvent(event({ content: 'ping' }))
    await relay.subscriptions[1]?.handlers.onEndOfStoredEvents?.()
    await relay.subscriptions[1]?.handlers.onEndOfStoredEvents?.()

    assert.deepEqual(replies, ['pong!'])
    assert.deepEqual(posts, ['👋', '準備完了！\nduration: 10sec.'])
    assert.equal(state.users.has('author'), true)
  })

  it('stopで受付を止め、実行中のhandlerを上限付きで待つ', async () => {
    const relay = new FakeRelay()
    const replies: string[] = []
    let releaseHandler: () => void = () => undefined
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve
    })
    const subscriptions = registerSubscriptions({
      relay,
      reminderDeletions: { subscribe: () => ({ close: () => undefined }) },
      publisher: {
        reply: async (content) => {
          replies.push(content)
        },
        post: async () => undefined,
        reaction: async () => undefined,
      },
      commands: [
        defineCommand({
          name: 'slow',
          match: (content) => content.match(/\bslow\b/i),
          handle: async (context) => {
            await handlerGate
            await context.reply('done')
            return 'handled'
          },
        }),
      ],
      state: { system: createDefaultSystemState(), users: new Map() },
      clock: { now: () => new Date(1_000_000), unixTime: () => 1_000 },
      random: { next: () => 0.5 },
      logger: { info: () => undefined, error: () => undefined },
      botPublicKey: 'bot',
      startedAtUnixTime: 990,
      requestShutdown: () => undefined,
      saveState: () => undefined,
    })

    const running = relay.subscriptions[1]?.handlers.onEvent(event({ content: 'slow' }))
    assert.deepEqual(await subscriptions.stop(10), { timedOutHandlers: 1 })
    assert.equal(relay.closedSubscriptions, 2)

    await relay.subscriptions[1]?.handlers.onEvent(event({ id: 'late', content: 'slow' }))
    releaseHandler()
    await running
    assert.deepEqual(replies, ['done'])
  })
})

describe('eventの受付', () => {
  it('先の日時のeventには、再接続や再起動をまたいでも1度だけ答える', async () => {
    const { state, start } = subscriptionHarness()
    const first = start()
    await first.command({ id: 'ahead', content: 'ping', created_at: 1_600 })
    await first.name({ id: 'ahead', content: '823', created_at: 1_600 })
    assert.deepEqual([first.replies, first.posts], [['pong!'], ['👋']])

    state.system = normalizeSystemState(structuredClone(state.system))
    state.system.responseTimer = 0
    const second = start()
    await second.command({ id: 'ahead', content: 'ping', created_at: 1_600 })
    await second.name({ id: 'ahead', content: '823', created_at: 1_600 })
    // 記録したeventが届き直しても、同じ人の新しい投稿には答える
    await second.command({ id: 'new', content: 'ping', created_at: 1_000 })
    assert.deepEqual([second.replies, second.posts], [['pong!'], []])
  })

  it('15分より先と1分より前の日時のeventには答えない', async () => {
    const { start } = subscriptionHarness()
    const { command, name, replies, posts } = start()
    for (const [index, created_at] of [1_901, 939, 1_900].entries()) {
      await command({ id: `${index}`, pubkey: `${index}`, content: 'ping', created_at })
      await name({ id: `${index}`, content: '823', created_at })
    }
    assert.equal(replies.length, 1)
    assert.equal(posts.length, 1)
  })

  it('記録は期限を過ぎたら消し、1000件までにする', () => {
    const system = createDefaultSystemState()
    for (let index = 0; index < 1_005; index += 1) {
      assert.ok(claimEvent(system, `${index}`, { created_at: 1_000 + index }, 1_000))
    }
    assert.equal(system.handledEvents.length, 1_000)
    assert.ok(claimEvent(system, 'later', { created_at: 5_000 }, 4_999))
    assert.deepEqual(system.handledEvents, [{ key: 'later', createdAt: 5_000 }])
    assert.ok(claimEvent(system, 'past', { created_at: 4_998 }, 4_999))
    assert.equal(system.handledEvents.length, 1)
  })

  it('くり返しのリマインダがある人だけ、話しかけた時刻を残す', async () => {
    const { state, start } = subscriptionHarness()
    const person = { noticeShown: true, lastTodo: 0, lastMemo: 0, lastTalkAt: 1 }
    const repeat = {
      eventId: 'r',
      eventPubkey: 'a',
      eventKind: 1,
      eventTags: [],
      rule: { weekdays: [1] },
      hour: 8,
      minute: 0,
      nextAt: 0,
      content: '',
    }
    state.system.repeats = [repeat]
    for (const pubkey of ['a', 'b']) {
      state.users.set(pubkey, { ...createDefaultUserState(), person })
      await start().command({ id: pubkey, pubkey, content: 'ありがとう', created_at: 1_000 })
    }
    assert.equal(state.users.get('a')?.person?.lastTalkAt, 1_000)
    assert.equal(state.users.get('b')?.person?.lastTalkAt, 1)

    // 名前だけの呼びかけも、ほかの人への応答の直後で答えないときも数える
    for (const [content, responseTimer, expected] of [
      ['やぶみちゃん', 0, 1_000],
      ['ヤッブミーン！', 0, 1_000],
      ['やぶみちゃん', 999, 1_000],
      ['こんにちは', 0, 1],
    ] as const) {
      state.users.set('a', { ...createDefaultUserState(), person })
      state.system.responseTimer = responseTimer
      await start().name({
        id: `${content}${responseTimer}`,
        pubkey: 'a',
        content,
        created_at: 1_000,
      })
      assert.equal(state.users.get('a')?.person?.lastTalkAt, expected, content)
    }
  })

  it('自分の投稿のcommandには答えない', async () => {
    const { command, replies } = subscriptionHarness().start()
    await command({ pubkey: 'bot', content: 'ping' })
    assert.deepEqual(replies, [])
  })

  it('名前への応答を投稿している間は、次の呼びかけに答えない。失敗したら答える', async () => {
    const { start } = subscriptionHarness()
    const bot = start()
    await Promise.all(['a', 'b', 'c'].map((id) => bot.name({ id, content: '823' })))
    assert.deepEqual(bot.posts, ['👋'])

    const failing = subscriptionHarness()
    const other = failing.start()
    failing.failPosting(true)
    await other.name({ id: 'a', content: '823' })
    failing.failPosting(false)
    await other.name({ id: 'b', content: '823' })
    assert.deepEqual(other.posts, ['👋'])
  })

  it('先の日時のeventは、答える前に記録を保存する。ふつうのeventでは保存しない', async () => {
    const { state, saves, start, failSaving } = subscriptionHarness()
    const { command, name, replies, posts } = start()
    await command({ id: 'now', pubkey: 'a', content: 'ping', created_at: 1_000 })
    await command({ id: 'past', pubkey: 'b', content: 'ping', created_at: 990 })
    assert.deepEqual(saves, [])

    await command({ id: 'ahead', pubkey: 'c', content: 'ping', created_at: 1_600 })
    await name({ id: 'ahead', content: '823', created_at: 1_600 })
    // 保存したときには、まだ答えていない
    assert.deepEqual(saves, [
      { keys: ['now', 'ahead'], answers: 2 },
      { keys: ['now', 'ahead', 'name:ahead'], answers: 3 },
    ])
    assert.equal(state.system.handledEvents.length, 3)

    failSaving()
    await command({ id: 'unsaved', pubkey: 'd', content: 'ping', created_at: 1_600 })
    assert.deepEqual([replies.length, posts.length], [4, 1])
  })
})

describe('runtime jobs', () => {
  it('scheduleを固定する', () => {
    assert.deepEqual(JOB_SCHEDULES, {
      dailyRanking: '0 0 * * *',
      saveMemory: '*/5 * * * *',
      deliverReminders: '*/30 * * * * *',
      healthcheck: '* * * * *',
    })
  })

  it('cron jobの完了を待ち、名前付きで重複実行を無効化する', async () => {
    const state = { system: createDefaultSystemState(), users: new Map() }
    const registrations: Array<{
      expression: string
      task: TaskFn
      options?: TaskOptions
    }> = []
    const stoppedJobs: string[] = []
    const destroyedJobs: string[] = []
    const errors: Array<{ message: string; details?: unknown }> = []
    let finishPing: () => void = () => undefined
    const startPing = () =>
      new Promise<{ ok: boolean }>((resolve) => {
        finishPing = () => resolve({ ok: true })
      })
    let ping = startPing

    const dependencies = {
      state,
      reminderDeletions: { isReady: () => true },
      memoryStore: {
        load: () => state,
        save: () => undefined,
      },
      publisher: {
        reply: async () => undefined,
        post: async () => undefined,
        reaction: async () => undefined,
      },
      relayQuery: {
        scan: async () => [],
        count: async () => 0,
        metadata: async () => null,
      },
      healthcheck: {
        ping: () => ping(),
      },
      relay: {
        getStatus: () => relayStatus(),
      },
      clock: {
        now: () => new Date(2_000),
        unixTime: () => 2,
      },
      logger: {
        info: () => undefined,
        error: (message, details) => {
          errors.push({ message, details })
        },
      },
      timezone: 'Asia/Tokyo',
    } satisfies JobDependencies
    const jobs = registerJobs(dependencies, {
      schedule: (expression, task, options) => {
        registrations.push({ expression, task, options })
        return scheduledTask(options?.name ?? expression, stoppedJobs, destroyedJobs)
      },
    })

    assert.deepEqual(
      registrations.map(({ expression, options }) => ({ expression, options })),
      [
        {
          expression: '0 0 * * *',
          options: {
            timezone: 'Asia/Tokyo',
            name: 'dailyRanking',
            noOverlap: true,
          },
        },
        {
          expression: '*/5 * * * *',
          options: {
            timezone: 'Asia/Tokyo',
            name: 'saveMemory',
            noOverlap: true,
          },
        },
        {
          expression: '*/30 * * * * *',
          options: {
            timezone: 'Asia/Tokyo',
            name: 'deliverReminders',
            noOverlap: true,
          },
        },
        {
          expression: '* * * * *',
          options: {
            timezone: 'Asia/Tokyo',
            name: 'healthcheck',
            noOverlap: true,
          },
        },
      ]
    )

    const healthcheckJob = registrations.find(({ options }) => options?.name === 'healthcheck')
    assert.ok(healthcheckJob)
    let completed = false
    const execution = Promise.resolve(healthcheckJob.task(taskContext())).then(() => {
      completed = true
    })
    await Promise.resolve()

    assert.equal(completed, false)

    finishPing()
    await execution

    assert.equal(completed, true)

    const jobError = new Error('healthcheck failed')
    ping = () => Promise.reject(jobError)
    await healthcheckJob.task(taskContext())

    assert.deepEqual(errors, [
      {
        message: 'cron job (healthcheck) に失敗しました',
        details: {
          expression: '* * * * *',
          error: jobError,
        },
      },
    ])

    ping = startPing
    const runningJob = Promise.resolve(healthcheckJob.task(taskContext()))
    let stopCompleted = false
    const stopping = jobs.stop(1_000).then((result) => {
      stopCompleted = true
      return result
    })
    await Promise.resolve()

    assert.deepEqual(stoppedJobs, ['dailyRanking', 'saveMemory', 'deliverReminders', 'healthcheck'])
    assert.equal(stopCompleted, false)
    assert.deepEqual(destroyedJobs, [])

    finishPing()
    await runningJob
    assert.deepEqual(await stopping, { timedOutJobNames: [] })
    assert.deepEqual(destroyedJobs, stoppedJobs)

    const timeoutRegistrations: Array<{ task: TaskFn; options?: TaskOptions }> = []
    const timeoutJobs = registerJobs(dependencies, {
      schedule: (expression, task, options) => {
        timeoutRegistrations.push({ task, options })
        return scheduledTask(options?.name ?? expression, [], [])
      },
    })
    const timedOutJob = timeoutRegistrations.find(({ options }) => options?.name === 'healthcheck')
    assert.ok(timedOutJob)
    const timedOutExecution = Promise.resolve(timedOutJob.task(taskContext()))

    assert.deepEqual(await timeoutJobs.stop(0), {
      timedOutJobNames: ['healthcheck'],
    })

    finishPing()
    await timedOutExecution
  })

  it('relay未接続中はhealthcheckを送信しない', async () => {
    let pings = 0
    const errors: unknown[] = []
    const healthcheck = {
      ping: async () => {
        pings += 1
        return { ok: true }
      },
    }
    const logger = {
      info: () => undefined,
      error: (_message: string, error?: unknown) => {
        errors.push(error)
      },
    }

    await runHealthcheck(healthcheck, { getStatus: () => relayStatus('backoff') }, logger)
    await runHealthcheck(healthcheck, { getStatus: () => relayStatus('connected') }, logger)

    assert.equal(pings, 1)
    assert.equal(errors.length, 1)
  })

  it('期限到来reminderだけを送信して除去する', async () => {
    const state = { system: createDefaultSystemState(), users: new Map() }
    state.system.reminderList = [
      {
        remindAt: 1_000,
        eventId: 'due',
        eventPubkey: 'author',
        eventKind: 1,
        eventTags: [],
        content: 'message',
      },
      {
        remindAt: 3_000,
        eventId: 'future',
        eventPubkey: 'author',
        eventKind: 1,
        eventTags: [],
        content: '',
      },
    ]
    const replies: string[] = []
    const savedReminderIds: string[][] = []

    await runReminderDelivery({
      reminderDeletions: { isReady: () => true },
      relay: { getStatus: () => relayStatus() },
      state,
      clock: { now: () => new Date(2_000), unixTime: () => 2 },
      logger: { info: () => undefined, error: () => undefined },
      memoryStore: {
        load: () => {
          throw new Error('not used')
        },
        save: (savedState) => {
          savedReminderIds.push(savedState.system.reminderList.map((reminder) => reminder.eventId))
        },
      },
      publisher: {
        reply: async (content) => {
          replies.push(content)
        },
        post: async () => undefined,
        reaction: async () => undefined,
      },
    })

    assert.deepEqual(replies, ['((🔔)) message'])
    assert.deepEqual(
      state.system.reminderList.map((reminder) => reminder.eventId),
      ['future']
    )
    assert.deepEqual(savedReminderIds, [['future']])
  })

  it('部分失敗時は成功分だけ保存し、次回は失敗分だけをretryする', async () => {
    const state = { system: createDefaultSystemState(), users: new Map() }
    state.system.reminderList = [
      {
        remindAt: 1_000,
        eventId: 'due-success',
        eventPubkey: 'author',
        eventKind: 1,
        eventTags: [],
        content: 'success',
      },
      {
        remindAt: 1_000,
        eventId: 'due-failure',
        eventPubkey: 'author',
        eventKind: 1,
        eventTags: [],
        content: 'failure',
      },
      {
        remindAt: 3_000,
        eventId: 'future',
        eventPubkey: 'author',
        eventKind: 1,
        eventTags: [],
        content: 'future',
      },
    ]
    const attemptedEventIds: string[] = []
    const failedEventIds = new Set(['due-failure'])
    const savedReminderIds: string[][] = []
    const errors: Array<{ message: string; details?: unknown }> = []
    const dependencies = {
      state,
      reminderDeletions: { isReady: () => true },
      relay: { getStatus: () => relayStatus() },
      clock: { now: () => new Date(2_000), unixTime: () => 2 },
      logger: {
        info: () => undefined,
        error: (message: string, details?: unknown) => {
          errors.push({ message, details })
        },
      },
      memoryStore: {
        load: () => {
          throw new Error('not used')
        },
        save: (savedState: typeof state) => {
          savedReminderIds.push(savedState.system.reminderList.map((reminder) => reminder.eventId))
        },
      },
      publisher: {
        reply: async (_content: string, target: Event) => {
          attemptedEventIds.push(target.id)
          if (failedEventIds.has(target.id)) {
            throw new Error(`publish failed: ${target.id}`)
          }
        },
        post: async () => undefined,
        reaction: async () => undefined,
      },
    }

    await runReminderDelivery(dependencies)

    assert.deepEqual(attemptedEventIds, ['due-success', 'due-failure'])
    assert.deepEqual(
      state.system.reminderList.map((reminder) => reminder.eventId),
      ['due-failure', 'future']
    )
    assert.deepEqual(savedReminderIds, [['due-failure', 'future']])
    assert.equal(errors.length, 1)
    assert.equal(errors[0]?.message, 'reminderの配信に失敗しました')
    assert.deepEqual(errors[0]?.details, {
      eventId: 'due-failure',
      remindAt: 1_000,
      error: new Error('publish failed: due-failure'),
    })

    failedEventIds.clear()
    await runReminderDelivery(dependencies)

    assert.deepEqual(attemptedEventIds, ['due-success', 'due-failure', 'due-failure'])
    assert.deepEqual(
      state.system.reminderList.map((reminder) => reminder.eventId),
      ['future']
    )
    assert.deepEqual(savedReminderIds, [['due-failure', 'future'], ['future']])
  })

  it('全失敗時はreminderを残して保存しない', async () => {
    const state = { system: createDefaultSystemState(), users: new Map() }
    state.system.reminderList = [
      {
        remindAt: 1_000,
        eventId: 'due-failure',
        eventPubkey: 'author',
        eventKind: 1,
        eventTags: [],
        content: '',
      },
    ]
    let saves = 0
    const errors: unknown[] = []

    await runReminderDelivery({
      reminderDeletions: { isReady: () => true },
      relay: { getStatus: () => relayStatus() },
      state,
      clock: { now: () => new Date(2_000), unixTime: () => 2 },
      logger: {
        info: () => undefined,
        error: (_message, details) => {
          errors.push(details)
        },
      },
      memoryStore: {
        load: () => {
          throw new Error('not used')
        },
        save: () => {
          saves += 1
        },
      },
      publisher: {
        reply: async () => {
          throw new Error('publish failed')
        },
        post: async () => undefined,
        reaction: async () => undefined,
      },
    })

    assert.deepEqual(
      state.system.reminderList.map((reminder) => reminder.eventId),
      ['due-failure']
    )
    assert.equal(saves, 0)
    assert.equal(errors.length, 1)
  })

  it('リレーが断ったreminderは取り除き、一時的な失敗は1日まで送り直す', async () => {
    const { state, run, replies, wait, fail } = reminderHarness(['blocked', 'busy', 'silent'])
    fail('blocked', new RelayPublishError('relay-rejected', 'blocked: not allowed'))
    fail('busy', new RelayPublishError('relay-rejected', 'rate-limited: slow down'))
    fail('silent', new RelayPublishError('queue-expired', 'timeout'))
    await run()
    assert.deepEqual(names(state), ['busy', 'silent'])

    wait(24 * 60 * 60 - 1)
    await run()
    assert.deepEqual(names(state), ['busy', 'silent'])
    wait(1)
    await run()
    assert.deepEqual(names(state), [])
    assert.equal(replies.length, 3 + 2 + 2)
  })

  it('reminderの送り直しは、10分の間は同じ時刻のeventにする', async () => {
    const { run, replies, wait, fail } = reminderHarness(['silent'])
    fail('silent', new RelayPublishError('queue-expired', 'timeout'))
    await run()
    wait(599)
    await run()
    wait(1)
    await run()
    assert.deepEqual(
      replies.map(({ created_at }) => created_at - (replies[0]?.created_at ?? 0)),
      [0, 0, 600]
    )
  })

  it('削除の履歴を読み終えるまで、reminderを配信しない', async () => {
    const { run, replies, setReady, state } = reminderHarness(['a'])
    setReady(false)
    await run()
    assert.deepEqual([replies.length, names(state)], [0, ['a']])
    setReady(true)
    await run()
    assert.deepEqual([replies.length, names(state)], [1, []])
  })

  it('多くのreminderは50件ずつ送り、送れない状態なら次の回に、まだ試していないものから送る', async () => {
    const ids = Array.from({ length: 120 }, (_, index) => `${index}`)
    const all = reminderHarness(ids)
    await all.run()
    assert.equal(all.peak(), 50)
    assert.deepEqual(names(all.state), [])

    const offline = reminderHarness(ids)
    for (const id of ids) offline.fail(id, new RelayPublishError('queue-expired', 'timeout'))
    await offline.run()
    assert.equal(offline.replies.length, 50)
    offline.wait(30)
    await offline.run()
    assert.equal(offline.replies[50]?.id, '50')
    assert.equal(names(offline.state).length, 120)
  })

  it('3種類の日次rankingをpublishする', async () => {
    const posts: string[] = []
    const filters: Filter[] = []
    const events = [1, 6, 7].map((kind, index) =>
      event({ kind, pubkey: String(index + 1).padStart(64, '0') })
    )
    const currentDay = new Date(2026, 6, 25)
    await runDailyRanking({
      clock: {
        now: () => new Date(2026, 6, 25, 12),
        unixTime: () => 0,
      },
      relayQuery: {
        scan: async (filter) => {
          filters.push(filter)
          return events
        },
        count: async () => 0,
        metadata: async () => null,
      },
      publisher: {
        reply: async () => undefined,
        post: async (content) => {
          posts.push(content)
        },
        reaction: async () => undefined,
      },
    })

    assert.deepEqual(filters, [
      {
        kinds: [1, 6, 7],
        since: getUnixTime(subDays(currentDay, 1)),
        until: getUnixTime(subSeconds(currentDay, 1)),
      },
    ])
    assert.equal(posts.length, 3)
    assert.match(posts[0] ?? '', /ノート\(kind: 1\)ランキング/)
    assert.match(posts[2] ?? '', /リアクション\(kind: 7\)ランキング/)
  })
})

describe('日次ranking', () => {
  it('名前を安全な形にし、1つの投稿に失敗しても残りを投稿する', async () => {
    const secretKey = new Uint8Array(32).fill(7)
    const metadata = finalizeEvent(
      {
        kind: 0,
        content: JSON.stringify({
          display_name: `太郎\n#tag https://example.com ${'あ'.repeat(65_000)}`,
        }),
        tags: [],
        created_at: 1,
      },
      secretKey
    )
    const posts: string[] = []
    await assert.rejects(
      runDailyRanking({
        clock: { now: () => new Date(2026, 6, 25, 12), unixTime: () => 0 },
        relayQuery: {
          scan: async () => [1, 6, 7].map((kind) => event({ kind, pubkey: metadata.pubkey })),
          count: async () => 0,
          metadata: async () => metadata,
        },
        publisher: {
          reply: async () => undefined,
          post: async (content) => {
            if (content.includes('kind: 1)')) throw new Error('rejected')
            posts.push(content)
          },
          reaction: async () => undefined,
        },
      }),
      /ノートランキングを投稿できませんでした/
    )
    assert.equal(posts.length, 2)
    const row = posts[0]?.split('\n').slice(3)
    assert.deepEqual(row, [
      `🥇 1 太郎 tag ${'あ'.repeat(22)}… (nostr:${npubEncode(metadata.pubkey)})`,
    ])
  })
})

describe('shutdown', () => {
  it('並行して呼ばれてもjob drain後の保存とcloseを一度だけ実行する', async () => {
    const calls: string[] = []
    let finishJobDrain: () => void = () => undefined
    const jobDrain = new Promise<void>((resolve) => {
      finishJobDrain = resolve
    })
    const controller = createShutdownController({
      state: { system: createDefaultSystemState(), users: new Map() },
      memoryStore: {
        load: () => {
          throw new Error('not used')
        },
        save: () => {
          calls.push('save')
        },
        close: () => {
          calls.push('memoryStore.close')
        },
      },
      relay: {
        connect: async () => undefined,
        getStatus: () => relayStatus(),
        publish: async () => 'ok',
        subscribe: () => ({ close: () => undefined }),
        close: () => {
          calls.push('relay.close')
        },
      },
      subscriptions: {
        stop: async () => {
          calls.push('subscriptions.stop')
          return { timedOutHandlers: 0 }
        },
      },
      jobs: {
        stop: async () => {
          calls.push('jobs.stop')
          await jobDrain
          return { timedOutJobNames: [] }
        },
      },
      keyValueStore: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined,
        keys: async () => [],
        close: async () => {
          calls.push('store.close')
        },
      },
      logger: { info: () => undefined, error: () => undefined },
    })

    const shutdowns = Promise.all([controller.shutdown('first'), controller.shutdown('second')])
    await new Promise((resolve) => setImmediate(resolve))

    assert.deepEqual(calls, ['subscriptions.stop', 'jobs.stop'])

    finishJobDrain()
    await shutdowns
    controller.saveState()

    assert.deepEqual(calls, [
      'subscriptions.stop',
      'jobs.stop',
      'save',
      'relay.close',
      'store.close',
      'memoryStore.close',
    ])
  })

  it('購読とcronの停止を同時に始め、共通の期限で待ってから保存する', async () => {
    const calls: string[] = []
    const timeouts: Array<number | undefined> = []
    let releaseHandlers: () => void = () => undefined
    const handlersDrained = new Promise<void>((resolve) => {
      releaseHandlers = resolve
    })
    const controller = createShutdownController({
      state: { system: createDefaultSystemState(), users: new Map() },
      memoryStore: {
        load: () => {
          throw new Error('not used')
        },
        save: () => {
          calls.push('save')
        },
      },
      relay: {
        connect: async () => undefined,
        getStatus: () => relayStatus(),
        publish: async () => 'ok',
        subscribe: () => ({ close: () => undefined }),
        close: () => undefined,
      },
      subscriptions: {
        stop: async (timeoutMs) => {
          calls.push('subscriptions.stop')
          timeouts.push(timeoutMs)
          await handlersDrained
          calls.push('subscriptions.drained')
          return { timedOutHandlers: 0 }
        },
      },
      jobs: {
        stop: async (timeoutMs) => {
          calls.push('jobs.stop')
          timeouts.push(timeoutMs)
          return { timedOutJobNames: [] }
        },
      },
      logger: { info: () => undefined, error: () => undefined },
      drainTimeoutMs: 1_234,
    })

    const shutdown = controller.shutdown('test')
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, ['subscriptions.stop', 'jobs.stop'])

    releaseHandlers()
    await shutdown
    assert.deepEqual(calls, ['subscriptions.stop', 'jobs.stop', 'subscriptions.drained', 'save'])
    assert.deepEqual(timeouts, [1_234, 1_234])
    assert.ok(SHUTDOWN_DRAIN_TIMEOUT_MS <= 5_000)
  })

  it('job drainがtimeoutしても名前を記録してcleanupを継続する', async () => {
    const calls: string[] = []
    const errors: Array<{ message: string; details?: unknown }> = []
    const controller = createShutdownController({
      state: { system: createDefaultSystemState(), users: new Map() },
      memoryStore: {
        load: () => {
          throw new Error('not used')
        },
        save: () => {
          calls.push('save')
        },
      },
      relay: {
        connect: async () => undefined,
        getStatus: () => relayStatus(),
        publish: async () => 'ok',
        subscribe: () => ({ close: () => undefined }),
        close: () => {
          calls.push('relay.close')
        },
      },
      subscriptions: {
        stop: async () => {
          calls.push('subscriptions.stop')
          return { timedOutHandlers: 0 }
        },
      },
      jobs: {
        stop: async () => {
          calls.push('jobs.stop')
          return { timedOutJobNames: ['deliverReminders'] }
        },
      },
      keyValueStore: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined,
        keys: async () => [],
        close: async () => {
          calls.push('store.close')
        },
      },
      logger: {
        info: () => undefined,
        error: (message, details) => {
          errors.push({ message, details })
        },
      },
    })

    await controller.shutdown('test')

    assert.deepEqual(calls, [
      'subscriptions.stop',
      'jobs.stop',
      'save',
      'relay.close',
      'store.close',
    ])
    assert.deepEqual(errors, [
      {
        message: '実行中のcron jobの終了待機がtimeoutしました',
        details: {
          jobNames: ['deliverReminders'],
        },
      },
    ])
  })

  it('cleanupの単一・複数失敗時も全stepを実行してAggregateErrorを返す', async () => {
    const failureCases: ShutdownCleanupStep[][] = [
      ['subscriptions.stop'],
      ['jobs.stop'],
      ['memoryStore.save'],
      ['relay.close'],
      ['keyValueStore.close'],
      ['memoryStore.close'],
      [...SHUTDOWN_CLEANUP_STEPS],
    ]

    for (const failingSteps of failureCases) {
      const { calls, causes, controller } = shutdownFailureHarness(failingSteps)

      await assert.rejects(controller.shutdown('test'), (error: unknown) => {
        assert.ok(error instanceof AggregateError)
        assert.equal(error.message, 'Botの終了処理に失敗しました')
        assert.deepEqual(
          error.errors.map((failure: unknown) => {
            assert.ok(failure instanceof Error)
            return {
              message: failure.message,
              cause: failure.cause,
            }
          }),
          failingSteps.map((step) => ({
            message: `cleanup step (${step}) に失敗しました`,
            cause: causes.get(step),
          }))
        )
        return true
      })

      assert.deepEqual(calls, SHUTDOWN_CLEANUP_STEPS)
    }
  })

  it('起動途中の失敗でも同じcleanup pathを使う', async () => {
    const calls: string[] = []
    await assert.rejects(
      startBot({
        relay: {
          connect: async () => {
            calls.push('connect')
          },
          getStatus: () => relayStatus(),
          publish: async () => 'ok',
          subscribe: () => {
            throw new Error('subscribe failed')
          },
          close: () => {
            calls.push('relay.close')
          },
        },
        publisher: {
          reply: async () => undefined,
          post: async () => undefined,
          reaction: async () => undefined,
        },
        commands: [],
        memoryStore: {
          load: () => ({ system: createDefaultSystemState(), users: new Map() }),
          save: () => {
            calls.push('save')
          },
        },
        relayQuery: {
          scan: async () => [],
          count: async () => 0,
          metadata: async () => null,
        },
        keyValueStore: {
          get: async () => null,
          set: async () => undefined,
          delete: async () => undefined,
          keys: async () => [],
          close: async () => {
            calls.push('store.close')
          },
        },
        clock: {
          now: () => new Date('2026-07-25T00:00:00+09:00'),
          unixTime: () => 1,
        },
        random: { next: () => 0.5 },
        logger: { info: () => undefined, error: () => undefined },
        botPublicKey: 'bot',
        timezone: 'Asia/Tokyo',
      }),
      /subscribe failed/
    )

    assert.deepEqual(calls, ['connect', 'save', 'relay.close', 'store.close'])
  })

  it('初回接続待ち中のSIGTERMでも接続待機とcleanupを終了する', async () => {
    const calls: string[] = []
    const listeners = new Map<string, () => void>()
    let rejectConnection: (error: Error) => void = () => undefined
    const processController: ProcessController = {
      once: (signal, listener) => {
        listeners.set(signal, listener)
      },
      off: (signal, listener) => {
        if (listeners.get(signal) === listener) {
          listeners.delete(signal)
        }
      },
      exit: (code) => {
        calls.push(`exit:${code}`)
        return undefined as never
      },
    }
    const starting = startBot({
      relay: {
        connect: () =>
          new Promise<void>((_resolve, reject) => {
            rejectConnection = reject
          }),
        getStatus: () => relayStatus('connecting'),
        publish: async () => 'ok',
        subscribe: () => ({ close: () => undefined }),
        close: () => {
          calls.push('relay.close')
          rejectConnection(new Error('connection aborted'))
        },
      },
      publisher: {
        reply: async () => undefined,
        post: async () => undefined,
        reaction: async () => undefined,
      },
      commands: [],
      memoryStore: {
        load: () => ({ system: createDefaultSystemState(), users: new Map() }),
        save: () => {
          calls.push('save')
        },
      },
      relayQuery: {
        scan: async () => [],
        count: async () => 0,
        metadata: async () => null,
      },
      clock: {
        now: () => new Date('2026-07-25T00:00:00+09:00'),
        unixTime: () => 1,
      },
      random: { next: () => 0.5 },
      logger: { info: () => undefined, error: () => undefined },
      botPublicKey: 'bot',
      timezone: 'Asia/Tokyo',
      processController,
    })

    listeners.get('SIGTERM')?.()
    await assert.rejects(starting, /connection aborted/)
    await new Promise<void>((resolve) => setImmediate(resolve))

    assert.equal(calls.filter((call) => call === 'relay.close').length, 1)
    assert.equal(calls.includes('save'), true)
    assert.equal(calls.includes('exit:0'), true)
    assert.equal(listeners.size, 0)
  })
})

function subscriptionHarness() {
  const state: BotState = { system: createDefaultSystemState(), users: new Map() }
  let failing = false
  let answers = 0
  let savingFails = false
  const saves: { keys: string[]; answers: number }[] = []
  const start = () => {
    const relay = new FakeRelay()
    const replies: string[] = []
    const posts: string[] = []
    registerSubscriptions({
      relay,
      reminderDeletions: { subscribe: () => ({ close: () => undefined }) },
      publisher: {
        reply: async (content) => {
          replies.push(content)
          answers += 1
        },
        post: async (content) => {
          await Promise.resolve()
          if (failing) throw new Error('publish failed')
          posts.push(content)
          answers += 1
        },
        reaction: async () => undefined,
      },
      commands: [
        defineCommand({
          name: 'ping',
          match: (content) => content.match(/\bping\b/i),
          handle: async (context) => {
            await context.reply('pong!')
            return 'handled'
          },
        }),
      ],
      state,
      clock: { now: () => new Date(1_000_000), unixTime: () => 1_000 },
      random: { next: () => 0.5 },
      logger: { info: () => undefined, error: () => undefined },
      botPublicKey: 'bot',
      startedAtUnixTime: 990,
      requestShutdown: () => undefined,
      saveState: () => {
        if (savingFails) throw new Error('disk full')
        saves.push({ keys: state.system.handledEvents.map(({ key }) => key), answers })
      },
    })
    const send = (index: number) => async (overrides: Partial<Event>) =>
      relay.subscriptions[index]?.handlers.onEvent(event(overrides))
    return { relay, replies, posts, name: send(0), command: send(1) }
  }
  return {
    state,
    start,
    saves,
    failSaving: () => {
      savingFails = true
    },
    failPosting: (value: boolean) => {
      failing = value
    },
  }
}

function reminderHarness(ids: readonly string[]) {
  const state = { system: createDefaultSystemState(), users: new Map() }
  let now = 1_800_000_000
  state.system.reminderList = ids.map((eventId) => ({
    remindAt: now * 1_000 - 1,
    eventId,
    eventPubkey: 'author',
    eventKind: 1,
    eventTags: [],
    content: '',
  }))
  const failures = new Map<string, Error>()
  const replies: Event[] = []
  let ready = true
  let sending = 0
  let peak = 0
  return {
    state,
    replies,
    peak: () => peak,
    setReady: (value: boolean) => {
      ready = value
    },
    fail: (id: string, error: Error) => failures.set(id, error),
    wait: (seconds: number) => {
      now += seconds
    },
    run: () =>
      runReminderDelivery({
        reminderDeletions: { isReady: () => ready },
        relay: { getStatus: () => relayStatus() },
        state,
        clock: { now: () => new Date(now * 1_000), unixTime: () => now },
        logger: { info: () => undefined, error: () => undefined },
        memoryStore: { load: () => state, save: () => undefined },
        publisher: {
          reply: async (_content, target, options) => {
            assert.equal(options?.priority, true)
            replies.push(target)
            sending += 1
            peak = Math.max(peak, sending)
            await Promise.resolve()
            sending -= 1
            const failure = failures.get(target.id)
            if (failure !== undefined) throw failure
          },
          post: async () => undefined,
          reaction: async () => undefined,
        },
      }),
  }
}

function names(state: { system: { reminderList: { eventId: string }[] } }): string[] {
  return state.system.reminderList.map(({ eventId }) => eventId)
}

class FakeRelay implements RelayClient {
  readonly subscriptions: Array<{
    filters: readonly Filter[]
    handlers: RelaySubscriptionHandlers
  }> = []
  closedSubscriptions = 0

  connect(): Promise<void> {
    return Promise.resolve()
  }

  getStatus(): RelayStatus {
    return relayStatus()
  }

  publish(): Promise<string> {
    return Promise.resolve('ok')
  }

  subscribe(filters: readonly Filter[], handlers: RelaySubscriptionHandlers): { close(): void } {
    this.subscriptions.push({ filters, handlers })
    return {
      close: () => {
        this.closedSubscriptions += 1
      },
    }
  }

  close(): void {}
}

function relayStatus(state: RelayConnectionState = 'connected'): RelayStatus {
  return {
    state,
    reconnectAttempts: state === 'backoff' ? 1 : 0,
    connectedAt: state === 'connected' ? 1 : null,
    disconnectedAt: state === 'backoff' ? 1 : null,
    lastEventAt: null,
    publishQueueSize: 0,
  }
}

function event(overrides: Partial<Event>): Event {
  return {
    id: 'event-id',
    pubkey: 'author',
    kind: 1,
    content: 'content',
    tags: [],
    created_at: 1_000,
    sig: 'signature',
    ...overrides,
  }
}

function scheduledTask(
  name: string,
  stoppedJobs: string[],
  destroyedJobs: string[]
): ScheduledTask {
  return {
    id: name,
    name,
    start: () => undefined,
    stop: () => {
      stoppedJobs.push(name)
    },
    getStatus: () => 'idle',
    destroy: () => {
      destroyedJobs.push(name)
    },
    execute: async () => undefined,
    getNextRun: () => null,
    on: () => undefined,
    off: () => undefined,
    once: () => undefined,
  }
}

function taskContext(): TaskContext {
  const date = new Date(2_000)
  return {
    date,
    dateLocalIso: date.toISOString(),
    triggeredAt: date,
  }
}

const SHUTDOWN_CLEANUP_STEPS = [
  'subscriptions.stop',
  'jobs.stop',
  'memoryStore.save',
  'relay.close',
  'keyValueStore.close',
  'memoryStore.close',
] as const

type ShutdownCleanupStep = (typeof SHUTDOWN_CLEANUP_STEPS)[number]

function shutdownFailureHarness(failingSteps: readonly ShutdownCleanupStep[]): {
  calls: ShutdownCleanupStep[]
  causes: ReadonlyMap<ShutdownCleanupStep, Error>
  controller: ReturnType<typeof createShutdownController>
} {
  const calls: ShutdownCleanupStep[] = []
  const causes = new Map(
    SHUTDOWN_CLEANUP_STEPS.map((step) => [step, new Error(`${step} failed`)] as const)
  )
  const runStep = (step: ShutdownCleanupStep) => {
    calls.push(step)
    if (failingSteps.includes(step)) {
      throw causes.get(step)
    }
  }
  const controller = createShutdownController({
    state: { system: createDefaultSystemState(), users: new Map() },
    memoryStore: {
      load: () => {
        throw new Error('not used')
      },
      save: () => runStep('memoryStore.save'),
      close: () => runStep('memoryStore.close'),
    },
    relay: {
      connect: async () => undefined,
      getStatus: () => relayStatus(),
      publish: async () => 'ok',
      subscribe: () => ({ close: () => undefined }),
      close: () => runStep('relay.close'),
    },
    subscriptions: {
      stop: async () => {
        runStep('subscriptions.stop')
        return { timedOutHandlers: 0 }
      },
    },
    jobs: {
      stop: async () => {
        runStep('jobs.stop')
        return { timedOutJobNames: [] }
      },
    },
    keyValueStore: {
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
      keys: async () => [],
      close: async () => runStep('keyValueStore.close'),
    },
    logger: { info: () => undefined, error: () => undefined },
  })

  return { calls, causes, controller }
}
