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
    assert.deepEqual([requests.latestOf(ALICE), requests.latestOf(BOB)], [{ at: 200 }, { at: 150 }])
    assert.equal(requests.latestOf('04'.repeat(32)), undefined)
    assert.deepEqual([requests.latest.length, requests.unreadableLines], [2, 0])
    assert.equal(new ForgottenListFile(file, '0b'.repeat(32)).read().latestOf(ALICE), undefined)
  })

  it('消し終えた時刻は、その頼みの分だけに使う', () => {
    const list = new ForgottenListFile(file, KEY)
    const latest = () => list.read().latestOf(ALICE)
    list.append(ALICE, 100)
    list.appendErased(ALICE, 100, 102)
    assert.match(readFileSync(file, 'utf8'), /\n\{"h":"[0-9a-f]{64}","at":100,"done":102\}\n$/)
    assert.deepEqual(latest(), { at: 100, erasedAt: 102 })
    // 前の頼みの消去が、次の頼みのあとに終わることもある
    list.append(ALICE, 107)
    list.appendErased(ALICE, 100, 109)
    assert.deepEqual(latest(), { at: 107 })
    list.appendErased(ALICE, 107, 106)
    assert.deepEqual(latest(), { at: 107 })
    list.appendErased(ALICE, 107, 110)
    assert.deepEqual(latest(), { at: 107, erasedAt: 110 })
    // 時計が戻ったあとや同じ秒の、まだ終えていない頼み
    list.append(ALICE, 105)
    assert.deepEqual(latest(), { at: 107 })
    assert.deepEqual([list.read().latest.length, list.read().unreadableLines], [1, 0])
  })

  it('書きかけの行があっても、次の行は読める', () => {
    const list = new ForgottenListFile(file, KEY)
    list.append(ALICE, 100)
    appendFileSync(file, '{"h":"00')
    list.append(BOB, 150)

    const requests = list.read()
    assert.deepEqual([requests.latestOf(ALICE), requests.latestOf(BOB)], [{ at: 100 }, { at: 150 }])
    assert.equal(requests.unreadableLines, 1)
  })

  it('書けないときと、ファイルがないときの読み取りは失敗する', () => {
    assert.throws(() => new ForgottenListFile(directory, KEY).append(ALICE, 1))
    assert.throws(() => new ForgottenListFile(file, KEY).read(), /ENOENT/)
  })
})
