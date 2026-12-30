import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { dispatchCommands } from '@/core/dispatcher.js'
import {
  type CurrencyData,
  createDefaultSystemState,
  createDefaultUserState,
} from '@/core/state.js'
import { createCurrencyCommands } from '@/features/currency/commands.js'

const RATES = { btc2usd: 50_000, btc2jpy: 8_000_000 }
const START = 1_800_000_000

describe('通貨換算command', () => {
  it('ドルと円は、bitcoinの2つのrateから求める', async () => {
    const { ask } = harness()
    assert.match(await ask('usdconv 100'), /^＄100 = 丰200000 ￥16000\n/)
    assert.match(await ask('jpyconv 16000'), /^￥16000 = 丰200000 ＄100\n/)
    assert.match(await ask('fiatconv usd 1'), /日本円で160でした/)
    assert.match(await ask('fiatconv jpy 160'), /USドルで1でした/)
  })

  it('保存済みのドル円の値は使わない', async () => {
    const { ask, calls } = harness({ ...RATES, usd2jpy: 0.185618, updateAt: START - 10 })
    assert.match(await ask('usdconv 100'), /￥16000\n/)
    assert.equal(calls(), 0)
  })

  it('3桁ごとの「,」を読む', async () => {
    const { ask } = harness()
    assert.match(await ask('satconv 1,000'), /^丰1000 = ￥80 /)
    assert.match(await ask('jpyconv 1,234,567'), /^￥1234567 = /)
    assert.match(await ask('fiatconv usd 1,000'), /^＄1000 は .*日本円で160000でした/)
    assert.match(await ask('fiatconv btc 0.5'), /^₿0.5 は 日本円で4000000、/)
  })

  it('数として読めなければ、換算しない', async () => {
    const { ask } = harness()
    for (const content of [
      'fiatconv usd abc',
      'fiatconv usd ',
      'fiatconv usd 1e999',
      `satconv ${'9'.repeat(400)}`,
    ]) {
      assert.equal(await ask(content), 'わかりませんでした…')
    }
  })

  it('聞かれたときに取得し、10分間は使い回す', async () => {
    const { ask, calls, wait } = harness()
    assert.equal(calls(), 0)
    await Promise.all([ask('satconv 1'), ask('usdconv 1')])
    wait(599)
    await ask('satconv 1')
    assert.equal(calls(), 1)
    wait(1)
    await ask('satconv 1')
    assert.equal(calls(), 2)
  })

  it('取得の失敗をlogに残す。通信の失敗はcodeとstatusだけにする', async () => {
    const { ask, errors, fail, wait } = harness()
    const failures = [
      Object.assign(new Error('GET https://api.example/path failed'), {
        code: 'ERR_BAD_REQUEST',
        status: 429,
      }),
      Object.assign(new Error('getaddrinfo ENOTFOUND api.example'), { code: 'ENOTFOUND' }),
      new Error('currency API responseにrates.usdがありません'),
    ]
    for (const failure of failures) {
      fail(true, failure)
      await Promise.all([ask('satconv 1'), ask('satconv 1')])
      wait(60)
    }
    assert.deepEqual(errors, [
      '為替rateの取得に失敗しました code: ERR_BAD_REQUEST, status: 429',
      '為替rateの取得に失敗しました code: ENOTFOUND',
      '為替rateの取得に失敗しました currency API responseにrates.usdがありません',
    ])
  })

  it('取得に失敗したら前の値を使い、なければ失敗と答える。1分は取り直さない', async () => {
    const without = harness()
    without.fail(true)
    assert.equal(await without.ask('satconv 1'), '取得に失敗しました…')
    assert.equal(await without.ask('fiatconv sat 1'), '取得に失敗しました…')
    assert.equal(without.calls(), 1)
    without.fail(false)
    without.wait(60)
    assert.match(await without.ask('satconv 1'), /^丰1 = /)

    const before = harness({ ...RATES, usd2jpy: 160, updateAt: START - 86_400 })
    before.fail(true)
    assert.match(await before.ask('usdconv 1'), /^＄1 = .*\nupdate at: 2027-01-14 /)
  })
})

function harness(currencyData?: CurrencyData) {
  const system = createDefaultSystemState()
  if (currencyData !== undefined) {
    system.currencyData = currencyData
  }
  let now = START
  let calls = 0
  let failing = false
  let failure = new Error('unavailable')
  const errors: string[] = []
  const commands = createCurrencyCommands({
    logger: {
      info: () => undefined,
      error: (message, error) => errors.push(`${message} ${(error as Error).message}`),
    },
    rates: {
      getRates: async () => {
        calls += 1
        if (failing) throw failure
        return RATES
      },
    },
  })
  return {
    calls: () => calls,
    errors,
    fail: (value: boolean, error = failure) => {
      failing = value
      failure = error
    },
    wait: (seconds: number) => {
      now += seconds
    },
    ask: async (content: string) => {
      const replies: string[] = []
      const event: Event = {
        id: 'id',
        pubkey: 'author',
        kind: 1,
        content,
        tags: [],
        created_at: now,
        sig: '',
      }
      await dispatchCommands(commands, {
        event,
        system,
        user: createDefaultUserState(),
        clock: { now: () => new Date(now * 1_000), unixTime: () => now },
        random: { next: () => 0 },
        reply: async (reply) => {
          replies.push(reply)
        },
        react: async () => undefined,
        requestShutdown: () => undefined,
        saveState: () => undefined,
      })
      return replies.join('\n---\n')
    },
  }
}
