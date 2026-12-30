import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { createExecutor, StrfryRelayQuery } from '@/adapters/strfry.js'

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

  it('定時の集計は、commandの待ちが上限でも先に動く', async () => {
    const started: string[] = []
    const query = new StrfryRelayQuery('/strfry', async (_, [, filter]) => {
      started.push(filter ?? '')
      await new Promise((resolve) => setTimeout(resolve, 1))
      return { stdout: '1\n' }
    })
    const others = Promise.allSettled(
      Array.from({ length: 100 }, () => query.count({ kinds: [1] }))
    )
    assert.equal(await query.beforeOthers().count({ kinds: [7] }), 1)

    assert.equal(started.indexOf('{"kinds":[7]}'), 4)
    const refused = (await others).filter(({ status }) => status === 'rejected')
    assert.equal(refused.length, 100 - 4 - 80)
  })

  it('時間内に終わらないprocessは、終了に応じなくても止めてから失敗にする', async () => {
    const directory = mkdtempSync(join(tmpdir(), '823chan-strfry-'))
    try {
      const executable = join(directory, 'strfry')
      const pidFile = join(directory, 'pid')
      writeFileSync(
        executable,
        `#!/bin/sh\ntrap '' TERM\necho $$ > '${pidFile}'\nwhile :; do sleep 0.05; done\n`
      )
      chmodSync(executable, 0o755)

      await assert.rejects(
        createExecutor(1_000, 100)(executable, []),
        /1000ms以内に終了しませんでした/
      )
      const pid = Number(readFileSync(pidFile, 'utf8'))
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('既定のexecutorは16 MiBを超えるscan出力も読み切る', async () => {
    const directory = mkdtempSync(join(tmpdir(), '823chan-strfry-'))
    try {
      const line = JSON.stringify({ ...event, content: 'x'.repeat(1_000) })
      const executable = join(directory, 'strfry')
      writeFileSync(executable, `#!/bin/sh\nyes '${line}' | head -n 20000\n`)
      chmodSync(executable, 0o755)

      const events = await new StrfryRelayQuery(executable).scan({})

      assert.equal(events.length, 20_000)
      assert.deepEqual(events[0], { ...event, content: 'x'.repeat(1_000) })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('既定のexecutorは異常終了をcallerへ伝える', async () => {
    const directory = mkdtempSync(join(tmpdir(), '823chan-strfry-'))
    try {
      const executable = join(directory, 'strfry')
      writeFileSync(executable, `#!/bin/sh\necho broken >&2\nexit 3\n`)
      chmodSync(executable, 0o755)

      await assert.rejects(new StrfryRelayQuery(executable).scan({}), /code: 3.*broken/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
