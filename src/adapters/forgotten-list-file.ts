import { createHmac } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import type { ForgottenList, ForgottenRequests } from '@/ports/forgotten-list.js'

const LINE_FEED = 0x0a

/**
 * 1行に1件のJSON `{"h":"<HMAC-SHA256>","at":<秒>}` を、足すだけのファイル。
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
    const directory = path.dirname(this.filePath)
    fs.mkdirSync(directory, { recursive: true })
    const file = fs.openSync(this.filePath, 'a+', 0o600)
    try {
      // 前に書きかけで止まっていたら、その行につなげない
      const separator = endsInsideLine(file) ? '\n' : ''
      fs.writeFileSync(file, `${separator}${JSON.stringify({ h: this.hash(pubkey), at })}\n`)
      fs.fsyncSync(file)
    } finally {
      fs.closeSync(file)
    }
    syncDirectory(directory)
  }

  read(): ForgottenRequests {
    const lastAt = new Map<string, number>()
    let unreadableLines = 0
    for (const line of fs.readFileSync(this.filePath, 'utf8').split('\n')) {
      if (line.trim().length === 0) continue
      const request = parseLine(line)
      if (request === undefined) unreadableLines += 1
      else lastAt.set(request.h, Math.max(request.at, lastAt.get(request.h) ?? 0))
    }
    return {
      times: [...lastAt.values()],
      unreadableLines,
      lastAt: (pubkey) => lastAt.get(this.hash(pubkey)),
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

function parseLine(line: string): { h: string; at: number } | undefined {
  try {
    const { h, at } = JSON.parse(line) as { h?: unknown; at?: unknown }
    return typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) && Number.isSafeInteger(at)
      ? { h, at: at as number }
      : undefined
  } catch {
    return undefined
  }
}
