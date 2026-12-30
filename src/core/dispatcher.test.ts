import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { defineCommand, type CommandContext, type CommandOutcome } from '@/core/command.js'
import { dispatchCommands } from '@/core/dispatcher.js'
import { createDefaultSystemState, createDefaultUserState } from '@/core/state.js'

describe('dispatchCommands', () => {
  it('diceの詳細commandを処理した後は単一diceを実行しない', async () => {
    const calls: string[] = []
    const commands = [
      command('dice-multi', /\bdice\s\d+d\d+\b/i, true, 'handled', calls),
      command('dice-single', /\bdice\b/i, false, 'handled', calls),
    ]

    const outcome = await dispatchCommands(commands, contextFor('dice 2d6'))

    assert.equal(outcome, 'handled')
    assert.deepEqual(calls, ['dice-multi'])
  })

  it('runWhenAlreadyHandledがtrueのcommandは複数実行する', async () => {
    const calls: string[] = []
    const commands = [
      command('ping', /\bping\b/i, true, 'handled', calls),
      command('count', /\bcount\b/i, true, 'handled', calls),
    ]

    await dispatchCommands(commands, contextFor('ping count'))

    assert.deepEqual(calls, ['ping', 'count'])
  })

  it('後続commandのskippedで現行のwFlagと同様に結果を更新する', async () => {
    const calls: string[] = []
    const commands = [
      command('first', /value/i, true, 'handled', calls),
      command('second', /value/i, true, 'skipped', calls),
    ]

    const outcome = await dispatchCommands(commands, contextFor('value'))

    assert.equal(outcome, 'skipped')
    assert.deepEqual(calls, ['first', 'second'])
  })

  it('先行commandが処理済みの場合はhelpを実行しない', async () => {
    const calls: string[] = []
    const commands = [
      command('ping', /\bping\b/i, true, 'handled', calls),
      command('help', /\bhelp\b/i, false, 'handled', calls),
    ]

    await dispatchCommands(commands, contextFor('ping help'))

    assert.deepEqual(calls, ['ping'])
  })
})

function command(
  name: string,
  pattern: RegExp,
  runWhenAlreadyHandled: boolean,
  outcome: CommandOutcome,
  calls: string[]
) {
  return defineCommand({
    name,
    runWhenAlreadyHandled,
    match: (content) => content.match(pattern),
    handle: async () => {
      calls.push(name)
      return outcome
    },
  })
}

function contextFor(content: string): CommandContext {
  return {
    event: eventWith(content),
    system: createDefaultSystemState(),
    user: createDefaultUserState(),
    clock: {
      now: () => new Date(1_700_000_000_000),
      unixTime: () => 1_700_000_000,
    },
    random: { next: () => 0.5 },
    reply: async () => undefined,
    react: async () => undefined,
    requestShutdown: () => undefined,
    saveState: () => undefined,
  }
}

function eventWith(content: string): Event {
  return {
    id: 'event-id',
    pubkey: 'author',
    kind: 1,
    content,
    tags: [],
    created_at: 1_700_000_000,
    sig: 'signature',
  }
}
