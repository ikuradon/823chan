import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { StrfryRelayQuery, type CommandResult } from '@/adapters/strfry.js'
import type { CommandContext } from '@/core/command.js'
import { dispatchCommands } from '@/core/dispatcher.js'
import { createDefaultSystemState, createDefaultUserState } from '@/core/state.js'
import { createRelayStatsCommands } from '@/features/relay-stats/commands.js'

describe('relay統計command', () => {
  it('集計が重なっても、strfryを同時に4つまでしか動かさない', async () => {
    const { ask, strfry } = harness()
    const replies = await Promise.all(['a', 'b', 'c'].map((key) => ask('info status', key)))

    assert.equal(strfry.peak, 4)
    // infoは1人17回、statusは全員で1回分（21回）
    assert.equal(strfry.count, 3 * 17 + 21)
    for (const reply of replies) {
      assert.match(reply[0] ?? '', /あなたのイベントは以下の通りです/)
      assert.match(reply[1] ?? '', /やぶみリレーの統計情報です/)
    }
  })

  it('infoの集計中に同じ人が続けて頼んでも、もう一度は集計しない', async () => {
    const { ask, strfry } = harness()
    const user = createDefaultUserState()
    const [first, second] = await Promise.all([ask('info', 'a', user), ask('info', 'a', user)])

    assert.match(first?.[0] ?? '', /あなたのイベント/)
    assert.match(second?.[0] ?? '', /^しばらく経ってから.*\ncooldown: 600$/)
    assert.equal(strfry.count, 17)
  })

  it('statusは10分の間、同じ答えを返す', async () => {
    const { ask, strfry, wait } = harness()
    const first = await ask('status', 'a')
    wait(599)
    assert.deepEqual(await ask('status', 'b'), first)
    assert.equal(strfry.count, 21)
    wait(1)
    await ask('status', 'a')
    assert.equal(strfry.count, 42)
  })

  it('集計に失敗したら、間を空けずにやり直せる', async () => {
    const { ask, strfry } = harness()
    const user = createDefaultUserState()
    strfry.failing = true
    await assert.rejects(ask('info', 'a', user), /failed/)
    await assert.rejects(ask('status', 'a'), /failed/)
    strfry.failing = false
    assert.match((await ask('info', 'a', user))[0] ?? '', /あなたのイベント/)
    assert.match((await ask('status', 'a'))[0] ?? '', /統計情報/)
  })

  it('待ちが上限を超えたら、混み合っていると答える', async () => {
    const { ask, strfry } = harness()
    const users = Array.from({ length: 10 }, (_, index) => `${index}`)
    const replies = (await Promise.all(users.map((key) => ask('info', key)))).flat()

    assert.ok(strfry.peak <= 4)
    assert.equal(replies.length, 10)
    assert.ok(replies.some((reply) => reply.includes('あなたのイベント')))
    assert.ok(replies.includes('集計が混み合っています…\n少し待ってからもう一度試してください！'))
  })
})

function harness() {
  let now = 1_000_000
  const strfry = { running: 0, peak: 0, count: 0, failing: false }
  const query = new StrfryRelayQuery('/strfry', async (_, arguments_): Promise<CommandResult> => {
    strfry.running += 1
    strfry.count += 1
    strfry.peak = Math.max(strfry.peak, strfry.running)
    await new Promise((resolve) => setTimeout(resolve, 1))
    strfry.running -= 1
    if (strfry.failing) throw new Error('failed')
    return { stdout: arguments_.includes('--count') ? '1\n' : '' }
  })
  const commands = createRelayStatsCommands(query)
  const ask = async (content: string, pubkey: string, user = createDefaultUserState()) => {
    const replies: string[] = []
    const context: CommandContext = {
      event: { id: 'id', pubkey, kind: 1, content, tags: [], created_at: now, sig: '' },
      system: createDefaultSystemState(),
      user,
      clock: { now: () => new Date(now * 1_000), unixTime: () => now },
      random: { next: () => 0 },
      reply: async (message) => {
        replies.push(message)
      },
      react: async () => undefined,
      requestShutdown: () => undefined,
      saveState: () => undefined,
    }
    await dispatchCommands(commands, context)
    return replies
  }
  return { ask, strfry, wait: (seconds: number) => (now += seconds) }
}
