import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { dispatchCommands } from '@/core/dispatcher.js'
import { createDefaultSystemState, createDefaultUserState } from '@/core/state.js'
import { createAccessCommands } from '@/features/access/commands.js'
import { createCommandRegistry } from '@/features/registry.js'
import { createSearchCommands } from '@/features/search/commands.js'
import { createWeatherCommands } from '@/features/weather/commands.js'
import type { NoteSearchResult } from '@/ports/external-services.js'

const commands = createCommandRegistry({
  basic: {
    blockHeight: { getBlockHeight: async () => 840_000 },
    reactions: { randomEmoji: () => '⭐' },
  },
  access: { adminHex: 'admin' },
  search: {
    calculator: { calculate: async () => '2' },
    search: { search: async () => ({ status: 'found', noteIds: ['00'.repeat(32)] }) },
  },
  weather: {
    locations: {
      find: async () => ({
        title: '東京都',
        coordinates: [139, 35],
      }),
    },
    weather: {
      getForecast: async () => null,
      getWeatherMapUrl: async () => 'https://weather.example/map.png',
      getLatestHimawariTarget: async () => ({
        baseTime: '20260725000000',
        validTime: '20260725000000',
        observedAt: new Date('2026-07-25T00:00:00+09:00'),
      }),
      renderHimawari: async (target) => ({
        target,
        url: 'https://weather.example/himawari.webp',
      }),
      renderRadar: async () => null,
    },
    logger: { info: () => undefined, error: () => undefined },
  },
  relayQuery: {
    scan: async () => [],
    count: async () => 0,
    metadata: async () => null,
  },
})

describe('command behavior', () => {
  it('基本commandのreplyを維持する', async () => {
    assert.deepEqual(await execute('ping'), ['pong!'])
    assert.deepEqual(await execute('dice 2d6'), ['1+1 = 2 が出ました'])
    assert.deepEqual(await execute('unixtime'), ['現在は1001です。'])
    assert.deepEqual(await execute('blocktime'), ['現在のblocktimeは840000です。'])
  })

  it('stateful countをuser stateへ反映する', async () => {
    const user = createDefaultUserState()
    assert.deepEqual(await execute('count', { user }), ['1回目です'])
    assert.deepEqual(await execute('カウント', { user }), ['2回目です'])
  })

  it('新規login bonusを初期化する', async () => {
    const user = createDefaultUserState()
    assert.deepEqual(await execute('ログボ', { user }), ['はじめまして！\n最初のログインです'])
    assert.equal(user.loginBonus?.totalLoginCount, 1)
  })

  it('calculator、search、locationをport経由で応答する', async () => {
    assert.deepEqual(await execute('calc 1+1'), ['結果は以下の通りです！\n2'])
    assert.match(
      (await execute('search keyword'))[0] ?? '',
      /^検索結果は以下の通りです！\nnostr:note/
    )
    assert.deepEqual(await execute('location 東京'), ['東京は東京都にあるみたいです！'])
  })

  it('searchの拒否・rate limit・障害を理由つきで返信する', async () => {
    const keywords: string[] = []
    const searchWith = (result: NoteSearchResult) =>
      createSearchCommands({
        calculator: { calculate: async () => '' },
        search: {
          search: async (keyword) => {
            keywords.push(keyword)
            return result
          },
        },
      })
    const reply = async (result: NoteSearchResult, content = 'search nostr') =>
      (await execute(content, { commands: searchWith(result) }))[0] ?? ''

    assert.equal(await reply({ status: 'found', noteIds: [] }), 'みつかりませんでした…')
    assert.match(await reply({ status: 'too_expensive' }), /よく使われる言葉すぎて/)
    assert.match(await reply({ status: 'invalid_query' }), /使えないみたいです/)
    assert.match(await reply({ status: 'rate_limited', retryAfterSeconds: 30 }), /30秒ほど待って/)
    assert.match(await reply({ status: 'rate_limited' }), /少し待って/)
    assert.match(await reply({ status: 'unavailable' }), /検索サービスがうまく応答しませんでした/)
    assert.deepEqual(
      await execute('search   ', { commands: searchWith({ status: 'unavailable' }) }),
      ['よくわかりませんでした…']
    )
    assert.ok(keywords.every((keyword) => keyword === 'nostr'))
  })

  it('optional service不足と権限不足を明示する', async () => {
    assert.deepEqual(await execute('passport'), ['正しく処理できませんでした…'])
    assert.deepEqual(await execute('push note on'), ['問題が発生しました…'])
    assert.deepEqual(await execute('reboot'), ['誰？'])
  })

  it('passportの書き込み失敗を返信で伝える', async () => {
    const failingCommands = createAccessCommands({
      adminHex: 'admin',
      keyValueStore: {
        set: async () => {
          throw new Error('redis down')
        },
        close: async () => undefined,
      },
    })
    assert.deepEqual(await execute('passport', { commands: failingCommands }), [
      '正しく処理できませんでした…',
    ])
  })

  it('helpをregistry metadataから生成する', async () => {
    const message = (await execute('help'))[0] ?? ''
    assert.match(message, /やぶみちゃんです/)
    assert.match(message, /\(ping\) : pong!と返信します！/)
    assert.match(message, /\(help\|ヘルプ\|へるぷ\)/)
  })

  it('外部serviceに失敗したら理由をlogに残して返信し、ひまわりのcacheは変えない', async () => {
    const errors: unknown[][] = []
    const fail = async () => Promise.reject(new Error('upload failed'))
    const weatherCommands = createWeatherCommands({
      locations: { find: fail },
      weather: {
        getForecast: fail,
        getWeatherMapUrl: fail,
        getLatestHimawariTarget: async () => ({
          baseTime: '20260725000000',
          validTime: '20260725000000',
          observedAt: new Date('2026-07-25T00:00:00+09:00'),
        }),
        renderHimawari: fail,
        renderRadar: fail,
      },
      logger: { info: () => undefined, error: (...args) => errors.push(args) },
    })
    const system = createDefaultSystemState()
    const before = structuredClone(system.himawariCache)
    const contents = [
      'ひまわり',
      'weather himawari',
      'weather radar 東京',
      '東京の天気',
      '天気図',
      '東京はどこ',
    ]
    for (const content of contents) {
      assert.deepEqual(await execute(content, { commands: weatherCommands, system }), [
        '何か問題が発生しました…',
      ])
    }
    assert.deepEqual(system.himawariCache, before)
    assert.equal(errors.length, contents.length)
    assert.match(String(errors[0]?.[1]), /upload failed/)
  })
})

async function execute(
  content: string,
  options: {
    user?: ReturnType<typeof createDefaultUserState>
    commands?: ReturnType<typeof createAccessCommands>
    system?: ReturnType<typeof createDefaultSystemState>
  } = {}
): Promise<string[]> {
  const replies: string[] = []
  await dispatchCommands(options.commands ?? commands, {
    event: event(content),
    system: options.system ?? createDefaultSystemState(),
    user: options.user ?? createDefaultUserState(),
    clock: {
      now: () => new Date(1_000_000),
      unixTime: () => 1_000,
    },
    random: { next: () => 0 },
    reply: async (message) => {
      replies.push(message)
    },
    react: async () => undefined,
    requestShutdown: () => undefined,
  })
  return replies
}

function event(content: string): Event {
  return {
    id: 'event-id',
    pubkey: 'author',
    kind: 1,
    content,
    tags: [],
    created_at: 1_000,
    sig: 'signature',
  }
}
