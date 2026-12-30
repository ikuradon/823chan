import { spawn } from 'node:child_process'
import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import { TaskQueue } from '@/adapters/task-queue.js'
import type { RelayQuery } from '@/ports/external-services.js'

const COMMAND_TIMEOUT_MS = 60_000
/** 終了を頼んでから、強制的に終わらせるまでの時間。 */
const KILL_AFTER_MS = 5_000
/** relayと同じdatabaseを読むので、同時に動かす数を抑える。 */
const MAX_CONCURRENT_COMMANDS = 4
/** `status` 1回（21件）と `info` 3回（51件）が重なっても待てる長さ。 */
const MAX_WAITING_COMMANDS = 80
const MAX_STDERR_LENGTH = 4_096

export interface CommandResult {
  stdout: string
}

export type CommandExecutor = (
  executable: string,
  arguments_: readonly string[]
) => Promise<CommandResult>

/**
 * strfryを実行し、標準出力を全て集める。
 * 前日分の全イベントのように大きな出力でも失敗しないよう、出力量の上限は設けない。
 */
export const createExecutor =
  (timeoutMs = COMMAND_TIMEOUT_MS, killAfterMs = KILL_AFTER_MS): CommandExecutor =>
  (executable, arguments_) =>
    new Promise((resolve, reject) => {
      const child = spawn(executable, [...arguments_], { stdio: ['ignore', 'pipe', 'pipe'] })
      const stdout: Buffer[] = []
      let stderr = ''
      let timer = setTimeout(() => {
        // 本当に終わるまで待ち、同時に動く数の上限を守る
        child.once('exit', () => {
          clearTimeout(timer)
          reject(new Error(`strfryが${timeoutMs}ms以内に終了しませんでした`))
        })
        child.kill('SIGTERM')
        timer = setTimeout(() => child.kill('SIGKILL'), killAfterMs)
      }, timeoutMs)

      child.stdout.on('data', (chunk: Buffer) => {
        stdout.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_LENGTH) {
          stderr += chunk.toString('utf8')
        }
      })
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (code === 0) {
          resolve({ stdout: Buffer.concat(stdout).toString('utf8') })
          return
        }
        reject(
          new Error(
            `strfryが失敗しました (code: ${code}, signal: ${signal}): ${stderr.slice(0, MAX_STDERR_LENGTH).trim()}`
          )
        )
      })
    })

export class StrfryRelayQuery implements RelayQuery {
  constructor(
    private readonly executable: string,
    private readonly execute: CommandExecutor = createExecutor(),
    private readonly queue = new TaskQueue({
      concurrency: MAX_CONCURRENT_COMMANDS,
      maxWaiting: MAX_WAITING_COMMANDS,
    }),
    private readonly first = false
  ) {}

  /** 同じ待ち行列を使い、commandの集計より先に動くもの。定時の投稿に使う。 */
  beforeOthers(): StrfryRelayQuery {
    return new StrfryRelayQuery(this.executable, this.execute, this.queue, true)
  }

  async scan(filter: Filter): Promise<Event[]> {
    const { stdout } = await this.run(['scan', JSON.stringify(filter)])
    return stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map(parseEvent)
  }

  async count(filter: Filter): Promise<number> {
    const { stdout } = await this.run(['scan', JSON.stringify(filter), '--count'])
    const count = Number(stdout.trim())
    if (!Number.isFinite(count)) {
      throw new Error('strfry countが数値ではありません')
    }
    return count
  }

  async metadata(pubkey: string): Promise<Event | null> {
    const events = await this.scan({
      authors: [pubkey],
      kinds: [0],
      limit: 1,
    })
    return events[0] ?? null
  }

  private run(arguments_: readonly string[]): Promise<CommandResult> {
    return this.queue.run(() => this.execute(this.executable, arguments_), this.first)
  }
}

function parseEvent(line: string): Event {
  const value: unknown = JSON.parse(line)
  if (!isEvent(value)) {
    throw new Error('strfryから不正なeventを受信しました')
  }
  return value
}

function isEvent(value: unknown): value is Event {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const event = value as Record<string, unknown>
  return (
    typeof event.id === 'string' &&
    typeof event.pubkey === 'string' &&
    typeof event.kind === 'number' &&
    typeof event.content === 'string' &&
    Array.isArray(event.tags) &&
    typeof event.created_at === 'number' &&
    typeof event.sig === 'string'
  )
}
