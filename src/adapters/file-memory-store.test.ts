import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { FileMemoryStore } from '@/adapters/file-memory-store.js'
import { createDefaultSystemState, createDefaultUserState } from '@/core/state.js'

const directories: string[] = []

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('FileMemoryStore', () => {
  it('legacy配列形式を読み込み、欠損値をnormalizeする', () => {
    const file = temporaryFile()
    writeFileSync(
      file,
      JSON.stringify([
        ['_', { statusTimer: 10 }],
        ['pubkey', { counter: 3 }],
      ])
    )

    const state = new FileMemoryStore(file).load()

    assert.equal(state.system.statusTimer, 10)
    assert.equal(state.system.responseTimer, 0)
    assert.deepEqual(state.users.get('pubkey'), {
      ...createDefaultUserState(),
      counter: 3,
    })
  })

  it('保存形式を維持してround-tripする', () => {
    const file = temporaryFile()
    const store = new FileMemoryStore(file)
    const state = {
      system: createDefaultSystemState(),
      users: new Map([['pubkey', { ...createDefaultUserState(), counter: 2 }]]),
    }

    store.save(state)

    const serialized: unknown = JSON.parse(readFileSync(file, 'utf8'))
    assert.ok(Array.isArray(serialized))
    assert.deepEqual(store.load(), state)
  })

  it('不正なroot形式を拒否する', () => {
    const file = temporaryFile()
    writeFileSync(file, '{}')

    assert.throws(() => new FileMemoryStore(file).load(), /root/)
  })
})

function temporaryFile(): string {
  const directory = mkdtempSync(join(tmpdir(), '823chan-memory-'))
  directories.push(directory)
  return join(directory, 'memory.json')
}
