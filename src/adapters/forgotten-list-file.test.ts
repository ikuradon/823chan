import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'

import { ForgottenListFile } from '@/adapters/forgotten-list-file.js'

const KEY = '0a'.repeat(32)
const ALICE = '02'.repeat(32)
const BOB = '03'.repeat(32)

describe('ForgottenListFile', () => {
  let directory: string
  let file: string
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), '823chan-forgotten-'))
    file = join(directory, 'forgotten.jsonl')
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('公開鍵を書かずに1行ずつ足し、最後に頼んだ時刻を読む', () => {
    const list = new ForgottenListFile(file, KEY)
    list.append(ALICE, 100)
    list.append(BOB, 150)
    list.append(ALICE, 200)

    const text = readFileSync(file, 'utf8')
    const h = createHmac('sha256', Buffer.from(KEY, 'hex')).update(ALICE).digest('hex')
    assert.equal(text.split('\n')[0], `{"h":"${h}","at":100}`)
    assert.equal(text.split('\n').length, 4)
    assert.doesNotMatch(text, new RegExp(`${ALICE}|${BOB}`))
    assert.equal(statSync(file).mode & 0o777, 0o600)

    const requests = list.read()
    assert.deepEqual([requests.lastAt(ALICE), requests.lastAt(BOB)], [200, 150])
    assert.equal(requests.lastAt('04'.repeat(32)), undefined)
    assert.deepEqual([requests.times, requests.unreadableLines], [[200, 150], 0])
    assert.equal(new ForgottenListFile(file, '0b'.repeat(32)).read().lastAt(ALICE), undefined)
  })

  it('書きかけの行があっても、次の行は読める', () => {
    const list = new ForgottenListFile(file, KEY)
    list.append(ALICE, 100)
    appendFileSync(file, '{"h":"00')
    list.append(BOB, 150)

    const requests = list.read()
    assert.deepEqual([requests.lastAt(ALICE), requests.lastAt(BOB)], [100, 150])
    assert.equal(requests.unreadableLines, 1)
  })

  it('書けないときと、ファイルがないときの読み取りは失敗する', () => {
    assert.throws(() => new ForgottenListFile(directory, KEY).append(ALICE, 1))
    assert.throws(() => new ForgottenListFile(file, KEY).read(), /ENOENT/)
  })
})
