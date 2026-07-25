import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { BcCalculator } from '@/adapters/bc-calculator.js'
import { StrfryRelayQuery } from '@/adapters/strfry.js'

const event: Event = {
  id: 'event-id',
  pubkey: 'pubkey',
  kind: 1,
  content: 'hello',
  tags: [],
  created_at: 1,
  sig: 'signature',
}

describe('StrfryRelayQuery', () => {
  it('scanのJSON Linesをtyped eventへ変換する', async () => {
    const query = new StrfryRelayQuery('/strfry', async (executable, arguments_) => {
      assert.equal(executable, '/strfry')
      assert.deepEqual(arguments_.slice(0, 1), ['scan'])
      return { stdout: `${JSON.stringify(event)}\n` }
    })

    assert.deepEqual(await query.scan({ kinds: [1] }), [event])
  })

  it('countを数値へ変換する', async () => {
    const query = new StrfryRelayQuery('/strfry', async () => ({ stdout: '42\n' }))
    assert.equal(await query.count({}), 42)
  })

  it('empty metadataをnullとして扱う', async () => {
    const query = new StrfryRelayQuery('/strfry', async () => ({ stdout: '' }))
    assert.equal(await query.metadata('pubkey'), null)
  })

  it('不正なeventを拒否する', async () => {
    const query = new StrfryRelayQuery('/strfry', async () => ({ stdout: '{}\n' }))
    await assert.rejects(query.scan({}), /不正なevent/)
  })

  it('process errorをcallerへ伝える', async () => {
    const query = new StrfryRelayQuery('/strfry', async () => {
      throw new Error('timeout')
    })
    await assert.rejects(query.scan({}), /timeout/)
  })
})

describe('BcCalculator', () => {
  it('timeout付きexecutorの結果を返す', async () => {
    const calculator = new BcCalculator(async (input, options) => {
      assert.equal(input, '1+1')
      assert.equal(options.timeoutMilliseconds, 5_000)
      return '2'
    })

    assert.equal(await calculator.calculate('1+1'), '2')
  })

  it('executor errorをcallerへ伝える', async () => {
    const calculator = new BcCalculator(async () => {
      throw new Error('process failed')
    })
    await assert.rejects(calculator.calculate('x'), /process failed/)
  })
})
