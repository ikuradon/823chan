import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

import type { RelayQuery } from '@/ports/external-services.js'

const execFileAsync = promisify(execFile)

export interface CommandResult {
  stdout: string
}

export type CommandExecutor = (
  executable: string,
  arguments_: readonly string[]
) => Promise<CommandResult>

const defaultExecutor: CommandExecutor = async (executable, arguments_) => {
  const result = await execFileAsync(executable, [...arguments_], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  return { stdout: result.stdout }
}

export class StrfryRelayQuery implements RelayQuery {
  constructor(
    private readonly executable: string,
    private readonly execute: CommandExecutor = defaultExecutor
  ) {}

  async scan(filter: Filter): Promise<Event[]> {
    const { stdout } = await this.execute(this.executable, ['scan', JSON.stringify(filter)])
    return stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 0)
      .map(parseEvent)
  }

  async count(filter: Filter): Promise<number> {
    const { stdout } = await this.execute(this.executable, [
      'scan',
      JSON.stringify(filter),
      '--count',
    ])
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
