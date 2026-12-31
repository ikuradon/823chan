import { createHmac } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import type { ForgottenList, ForgottenRequest, ForgottenRequests } from '@/ports/forgotten-list.js'

const LINE_FEED = 0x0a

interface ListLine {
  h: string
  at: number
  done?: number
}

/**
 * 1行に1件のJSON `{"h":"<HMAC-SHA256>","at":<秒>}` を、足すだけのファイル。
 * 全部消し終えたら、同じ `h` と `at` に、終えた時刻 `done` を添えた行を足す。
 * `h` は公開鍵（小文字のhex 64桁の文字列）から作るので、鍵がなければ公開鍵の総当たりでも分からない。
 */
export class ForgottenListFile implements ForgottenList {
  private readonly key: Buffer

  constructor(
    private readonly filePath: string,
    keyHex: string
  ) {
    this.key = Buffer.from(keyHex, 'hex')
  }

  append(pubkey: string, at: number): void {
    this.appendLine({ h: this.hash(pubkey), at })
  }

  appendErased(pubkey: string, at: number, erasedAt: number): void {
    this.appendLine({ h: this.hash(pubkey), at, done: erasedAt })
  }

  private appendLine(line: ListLine): void {
    const directory = path.dirname(this.filePath)
    fs.mkdirSync(directory, { recursive: true })
    const file = fs.openSync(this.filePath, 'a+', 0o600)
    try {
      // 前に書きかけで止まっていたら、その行につなげない
      const separator = endsInsideLine(file) ? '\n' : ''
      fs.writeFileSync(file, `${separator}${JSON.stringify(line)}\n`)
      fs.fsyncSync(file)
    } finally {
      fs.closeSync(file)
    }
    syncDirectory(directory)
  }

  read(): ForgottenRequests {
    const latest = new Map<string, ForgottenRequest>()
    let unreadableLines = 0
    for (const line of fs.readFileSync(this.filePath, 'utf8').split('\n')) {
      if (line.trim().length === 0) continue
      const parsed = parseLine(line)
      if (parsed === undefined) {
        unreadableLines += 1
        continue
      }
      const { h, at, done } = parsed
      const known = latest.get(h)
      if (done === undefined) {
        // 新しい頼み。時計が戻って時刻が前や同じになっていても、まだ終えていない
        latest.set(h, { at: Math.max(at, known?.at ?? at) })
      } else if (known === undefined || at >= known.at) {
        // 前の頼みを終えても、次の頼みの分は残っているので、最後の頼みのものだけを使う
        latest.set(h, { at, erasedAt: done })
      }
    }
    return {
      latest: [...latest.values()],
      unreadableLines,
      latestOf: (pubkey) => latest.get(this.hash(pubkey)),
    }
  }

  private hash(pubkey: string): string {
    return createHmac('sha256', this.key).update(pubkey).digest('hex')
  }
}

function endsInsideLine(file: number): boolean {
  const { size } = fs.fstatSync(file)
  if (size === 0) return false
  const last = Buffer.alloc(1)
  fs.readSync(file, last, 0, 1, size - 1)
  return last[0] !== LINE_FEED
}

/** 新しく作ったファイルの名前も、diskに残す。 */
function syncDirectory(directory: string): void {
  const handle = fs.openSync(directory, 'r')
  try {
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
}

function parseLine(line: string): ListLine | undefined {
  try {
    const { h, at, done } = JSON.parse(line) as Record<string, unknown>
    if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h) || !isTime(at)) return undefined
    // 終えた時刻が頼みより前なら、時計がずれている。終えたとはみなさない
    return { h, at, ...(isTime(done) && done >= at ? { done } : {}) }
  } catch {
    return undefined
  }
}

function isTime(value: unknown): value is number {
  return Number.isSafeInteger(value)
}
