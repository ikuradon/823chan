import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type BotState, createDefaultSystemState, createDefaultUserState } from '@/core/state.js'
import { RelayPublishError } from '@/ports/relay-client.js'
import { runReminderDelivery } from '@/runtime/jobs.js'

const at = (text: string) => new Date(text).getTime()
const note = (eventId: string) => ({
  eventId,
  eventPubkey: 'author',
  eventKind: 1,
  eventTags: [],
})

describe('todoとくり返しのお知らせ', () => {
  it('todoの時刻には1度だけ知らせ、終えるまで残す', async () => {
    const { run, sent, state, set } = harness('2026-12-31T17:59:00')
    state.system.entries = [
      {
        ...note('a'),
        kind: 'todo',
        number: 3,
        content: '#牛乳を買う',
        dueAt: at('2026-12-31T18:00:00'),
        reminded: false,
      },
    ]
    await run()
    assert.deepEqual(sent, [])
    set('2026-12-31T18:00:10')
    await run()
    await run()
    assert.deepEqual(sent, [
      '((🔔)) todo 3番「# 牛乳を買う」の時間です！\n終わったら「todo 3 できた」と送ってください！',
    ])
    assert.deepEqual(
      state.system.entries.map(({ reminded }) => reminded),
      [true]
    )
  })

  it('くり返しは次の日時に進み、止まっていた間の分は1度だけ送る', async () => {
    const { run, sent, state, set, nextTimes } = harness('2027-01-04T08:00:10')
    addRepeat(state)
    await run()
    await run()
    assert.deepEqual([sent, nextTimes()], [['((🔔)) ゴミ出し'], [at('2027-01-11T08:00:00')]])
    set('2027-02-03T12:00:00')
    await run()
    await run()
    assert.deepEqual([sent.length, nextTimes()], [2, [at('2027-02-08T08:00:00')]])
  })

  it('送れない間は同じ1件を送り直し、断られたら次の日時に進む', async () => {
    const { run, sent, state, control, set, nextTimes } = harness('2027-01-04T08:00:10')
    addRepeat(state)
    control.error = new RelayPublishError('queue-expired', 'timeout')
    await run()
    set('2027-01-04T12:00:00')
    await run()
    assert.deepEqual(nextTimes(), [at('2027-01-04T08:00:00')])
    control.error = undefined
    await run()
    assert.deepEqual([sent.length, nextTimes()], [1, [at('2027-01-11T08:00:00')]])
    set('2027-01-11T08:00:10')
    control.error = new RelayPublishError('relay-rejected', 'blocked: no')
    await run()
    assert.deepEqual([sent.length, nextTimes()], [1, [at('2027-01-18T08:00:00')]])
  })

  it('3か月お話がなければ、最後と伝えて終える', async () => {
    const { run, sent, state, set } = harness('2027-03-29T08:00:10')
    addRepeat(state)
    state.system.repeats = [{ ...state.system.repeats[0]!, nextAt: at('2027-03-29T08:00:00') }]
    await run()
    assert.deepEqual([sent, state.system.repeats.length], [['((🔔)) ゴミ出し'], 1])
    set('2027-04-05T08:00:10')
    await run()
    assert.equal(
      sent[1],
      '((🔔)) ゴミ出し\n3か月お話がなかったので、このくり返しはこれで最後にします！続けるときは、もう一度登録してください！'
    )
    assert.deepEqual(state.system.repeats, [])
  })

  it('送っている間に取り除かれたものは、元に戻さない', async () => {
    const { run, state, control } = harness('2027-01-04T08:00:10')
    addRepeat(state)
    control.whileSending = () => {
      state.system.repeats = []
    }
    await run()
    assert.deepEqual(state.system.repeats, [])
  })
})

function addRepeat(state: BotState): void {
  state.system.repeats = [
    {
      ...note('r'),
      rule: { weekdays: [1] },
      hour: 8,
      minute: 0,
      nextAt: at('2027-01-04T08:00:00'),
      content: 'ゴミ出し',
    },
  ]
  state.users.set('author', {
    ...createDefaultUserState(),
    person: {
      noticeShown: false,
      lastTodo: 0,
      lastMemo: 0,
      lastTalkAt: at('2027-01-01T00:00:00') / 1_000,
    },
  })
}

function harness(start: string) {
  let now = new Date(start)
  const state: BotState = { system: createDefaultSystemState(), users: new Map() }
  const sent: string[] = []
  const control: { error?: Error | undefined; whileSending?: () => void } = {}
  return {
    state,
    sent,
    control,
    nextTimes: () => state.system.repeats.map(({ nextAt }) => nextAt),
    set: (time: string) => {
      now = new Date(time)
    },
    run: () =>
      runReminderDelivery({
        reminderDeletions: { isReady: () => true },
        state,
        clock: { now: () => now, unixTime: () => Math.floor(now.getTime() / 1_000) },
        logger: { info: () => undefined, error: () => undefined },
        memoryStore: { load: () => state, save: () => undefined },
        publisher: {
          reply: async (content) => {
            control.whileSending?.()
            if (control.error !== undefined) throw control.error
            sent.push(content)
          },
          post: async () => undefined,
          reaction: async () => undefined,
        },
      }),
  }
}
