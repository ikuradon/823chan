import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'
import { type Filter, matchFilters } from 'nostr-tools/filter'

import { NostrRelayClient, type RelayTransport } from '@/adapters/nostr-relay.js'
import { type BotState, createDefaultSystemState } from '@/core/state.js'
import { ReminderDeletions } from '@/runtime/reminder-deletions.js'

describe('ReminderDeletions', () => {
  it('接続したら、残っている予定について削除の履歴を読み、終わるまで配信を待たせる', async () => {
    const { connect, deletions, names, latest, saves } = harness(['a', 'b'])
    assert.equal(deletions.isReady(), false)
    await connect()
    assert.deepEqual(latest().filters(), [{ kinds: [5], since: 1_000 }])

    await latest().finish(0)
    assert.deepEqual(latest().filters(), [
      { kinds: [5], since: 1_000 },
      { kinds: [5], '#e': ['a', 'b'] },
    ])
    assert.equal(deletions.isReady(), false)

    await latest().send(1, deletion('other', 'b'))
    await latest().send(1, deletion('author', 'a'))
    assert.deepEqual([names(), saves()], [['b'], 1])
    await latest().finish(1)
    assert.equal(deletions.isReady(), true)

    // 日時が起動より前の削除があとから届いても受け取る
    await latest().send(1, deletion('author', 'b'))
    assert.deepEqual(names(), [])
  })

  it('くり返し、todo、メモも、本人の削除だけで取り除く', async () => {
    const { connect, latest, state, saves } = harness(['a'])
    const note = (eventId: string) => ({
      eventId,
      eventPubkey: 'author',
      eventKind: 1,
      eventTags: [],
      content: '',
    })
    const entry = { number: 1, reminded: false }
    state.system.repeats = [
      {
        ...note('r'),
        rule: { weekdays: [1] },
        hour: 8,
        minute: 0,
        nextAt: 0,
        endingNotified: false,
      },
    ]
    state.system.entries = [
      { ...note('t'), ...entry, kind: 'todo' },
      { ...note('m'), ...entry, kind: 'memo' },
    ]
    const left = () =>
      [...state.system.repeats, ...state.system.entries].map(({ eventId }) => eventId)
    await connect()
    await latest().finish(0)
    assert.deepEqual(latest().filters()[1], { kinds: [5], '#e': ['a', 'r', 't', 'm'] })
    for (const id of ['r', 't', 'm']) await latest().send(1, deletion('other', id))
    assert.deepEqual([left(), saves()], [['r', 't', 'm'], 0])
    await latest().send(1, deletion('author', 't'))
    await latest().send(1, deletion('author', 'r'))
    assert.deepEqual([left(), saves()], [['m'], 2])
  })

  it('つなぎ直したら、そのときの予定を60秒の制限なしに読み直す', async () => {
    const { add, advance, connect, deletions, latest, names, reconnect } = harness(['a'])
    await connect()
    await latest().finish(0)
    await latest().finish(1)
    add('added')

    latest().disconnect()
    assert.equal(deletions.isReady(), false)
    advance(600)
    await reconnect()
    assert.equal(deletions.isReady(), false)
    await latest().finish(0)
    const last = latest().filters().length - 1
    assert.deepEqual(latest().filters()[last], { kinds: [5], '#e': ['a', 'added'] })
    assert.deepEqual(latest().open(), [0, last])
    await latest().send(last, deletion('author', 'added'))
    await latest().finish(last)
    assert.deepEqual([names(), deletions.isReady()], [['a'], true])
  })

  it('読んでいる途中で切れても、つなぎ直した先で全部を読むまで待つ', async () => {
    const { advance, connect, deletions, latest, reconnect } = harness(['a'])
    await connect()
    await latest().finish(0)
    latest().disconnect()
    advance(600)
    await reconnect()
    // 前の接続で始めた購読も、期間を限らずに読み直す
    const index = latest()
      .filters()
      .findIndex((filter) => filter['#e'] !== undefined)
    assert.deepEqual(latest().filters()[index], { kinds: [5], '#e': ['a'] })
    await latest().finish(index)
    assert.equal(deletions.isReady(), false)

    await latest().finish(0)
    await latest().finish(latest().filters().length - 1)
    assert.equal(deletions.isReady(), true)
  })

  it('予定がなければすぐに、リレーが応答しなくても30秒で配信できる', async () => {
    const empty = harness([])
    await empty.connect()
    await empty.latest().finish(0)
    assert.equal(empty.deletions.isReady(), true)
    assert.equal(empty.latest().filters().length, 1)

    const silent = harness(['a'])
    await silent.connect()
    await silent.latest().finish(0)
    silent.advance(29)
    assert.equal(silent.deletions.isReady(), false)
    silent.advance(1)
    assert.equal(silent.deletions.isReady(), true)
    // 期限が来ると読み終わりの知らせが届く
    await silent.latest().finish(1)
    assert.equal(silent.logs.length, 1)
    assert.equal(empty.logs.length, 0)
  })

  it('多くの予定は500件ずつに分け、全部を読み終えるまで待つ', async () => {
    const { connect, deletions, latest } = harness(
      Array.from({ length: 1_001 }, (_, index) => `${index}`)
    )
    await connect()
    await latest().finish(0)
    assert.deepEqual(
      latest()
        .filters()
        .slice(1)
        .map((filter) => filter['#e']?.length),
      [500, 500, 1]
    )
    // 1つの購読の読み終わりは、リレーの知らせか30秒の期限で決まる
    assert.equal(latest().timeouts()[1], 30_000)
    await latest().finish(1)
    await latest().finish(3)
    assert.equal(deletions.isReady(), false)
    await latest().finish(2)
    assert.equal(deletions.isReady(), true)
  })

  it('閉じたら、読んでいる途中の購読も閉じる', async () => {
    const { connect, latest, subscription } = harness(['a'])
    await connect()
    await latest().finish(0)
    subscription.close()
    assert.deepEqual(latest().open(), [])
  })
})

type Handlers = Parameters<RelayTransport['subscribe']>[1]

class FakeTransport implements RelayTransport {
  connected = false
  onclose: (() => void) | null = null
  private readonly subscriptions: { filters: Filter[]; handlers: Handlers; closed: boolean }[] = []

  async connect(): Promise<void> {
    this.connected = true
  }

  async publish(): Promise<string> {
    return 'ok'
  }

  subscribe(filters: Filter[], handlers: Handlers): { close(): void } {
    const subscription = { filters, handlers, closed: false }
    this.subscriptions.push(subscription)
    return {
      close: () => {
        subscription.closed = true
      },
    }
  }

  close(): void {
    this.connected = false
  }

  disconnect(): void {
    this.connected = false
    this.onclose?.()
  }

  filters = () => this.subscriptions.flatMap(({ filters }) => filters)
  timeouts = () => this.subscriptions.map(({ handlers }) => handlers.eoseTimeout)
  open = () => this.subscriptions.flatMap(({ closed }, index) => (closed ? [] : [index]))

  async send(index: number, event: Event): Promise<void> {
    const subscription = this.subscriptions[index]
    if (subscription && !subscription.closed && matchFilters(subscription.filters, event)) {
      subscription.handlers.onevent(event)
    }
    await flush()
  }

  async finish(index: number): Promise<void> {
    this.subscriptions[index]?.handlers.oneose?.()
    await flush()
  }
}

function harness(eventIds: readonly string[]) {
  let now = 1_000
  let saves = 0
  const transports: FakeTransport[] = []
  const logs: string[] = []
  const relay = new NostrRelayClient('wss://relay.example', {
    transportFactory: () => {
      const transport = new FakeTransport()
      transports.push(transport)
      return transport
    },
    reconnectBackoffMs: [1],
    random: () => 0,
    now: () => now * 1_000,
  })
  const state: BotState = { system: createDefaultSystemState(), users: new Map() }
  const add = (eventId: string) => {
    state.system.reminderList = [
      ...state.system.reminderList,
      { remindAt: 0, eventId, eventPubkey: 'author', eventKind: 1, eventTags: [], content: '' },
    ]
  }
  eventIds.forEach(add)
  const deletions = new ReminderDeletions({
    relay,
    state,
    clock: { now: () => new Date(now * 1_000), unixTime: () => now },
    logger: { info: (message) => logs.push(message), error: () => undefined },
    saveState: () => {
      saves += 1
    },
  })
  const subscription = deletions.subscribe(now, (handler) => handler())
  const latest = () => transports.at(-1) ?? assert.fail('接続していない')
  return {
    add,
    deletions,
    latest,
    logs,
    state,
    subscription,
    names: () => state.system.reminderList.map(({ eventId }) => eventId),
    saves: () => saves,
    advance: (seconds: number) => {
      now += seconds
    },
    connect: () => relay.connect(),
    reconnect: async () => {
      const deadline = Date.now() + 2_000
      while (relay.getStatus().state !== 'connected') {
        assert.ok(Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    },
  }
}

function deletion(pubkey: string, eventId: string): Event {
  return {
    id: `delete-${pubkey}-${eventId}`,
    pubkey,
    kind: 5,
    content: '',
    tags: [['e', eventId]],
    created_at: 1,
    sig: '',
  }
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve))
}
