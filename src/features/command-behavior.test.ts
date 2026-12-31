import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { dispatchCommands } from '@/core/dispatcher.js'
import { createDefaultSystemState, createDefaultUserState } from '@/core/state.js'
import { createAccessCommands } from '@/features/access/commands.js'
import { createCommandRegistry } from '@/features/registry.js'
import { createSearchCommands } from '@/features/search/commands.js'
import { createWeatherCommands } from '@/features/weather/commands.js'
import { ServiceBusyError, type NoteSearchResult } from '@/ports/external-services.js'

const commands = createCommandRegistry({
  basic: {
    blockHeight: { getBlockHeight: async () => 840_000 },
    reactions: { randomEmoji: () => '⭐' },
  },
  access: { adminHex: 'admin' },
  currency: {
    rates: { getRates: async () => ({ btc2usd: 100, btc2jpy: 15_000 }) },
    logger: { info: () => undefined, error: () => undefined },
  },
  reminder: { logger: { info: () => undefined, error: () => undefined } },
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
  botPublicKey: '',
  relayQuery: {
    scan: async () => [],
    count: async () => 0,
    metadata: async () => null,
  },
  holidays: { getHolidays: async () => [] },
  logger: { info: () => undefined, error: () => undefined },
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
        get: async () => null,
        set: async () => {
          throw new Error('redis down')
        },
        delete: async () => undefined,
        keys: async () => [],
        close: async () => undefined,
      },
    })
    assert.deepEqual(await execute('passport', { commands: failingCommands }), [
      '正しく処理できませんでした…',
    ])
  })

  it('許可証は8日で消えるように保存し、もっと長いものは縮めない', async () => {
    const values = new Map<string, unknown[]>()
    const accessCommands = createAccessCommands({
      adminHex: 'admin',
      keyValueStore: {
        get: async (key) => values.get(key)?.[0]?.toString() ?? null,
        set: async (key, ...value) => {
          values.set(key, value)
        },
        delete: async () => undefined,
        keys: async () => [],
        close: async () => undefined,
      },
    })
    const now = new Date('2026-07-25T00:00:00+09:00')
    const day = 24 * 60 * 60 * 1_000
    const ask = (content: string) => execute(content, { commands: accessCommands, now })
    const week = now.getTime() + 7 * day

    assert.match((await ask('passport'))[0] ?? '', /\n2026-08-01 00:00 まで/)
    assert.deepEqual(values.get('passport-author'), [week, 8 * day])
    values.set('passport-author', [week - 1])
    await ask('passport')
    assert.deepEqual(values.get('passport-author'), [week, 8 * day])
    values.set('passport-author', [week + day])
    assert.match((await ask('passport'))[0] ?? '', /\n2026-08-02 00:00 まで/)
    assert.deepEqual(values.get('passport-author'), [week + day])

    // 通知の設定は消えない
    await ask('push note off')
    assert.deepEqual(values.get('push-author-1'), [0])
  })

  it('helpをregistry metadataから生成する', async () => {
    const message = (await execute('help'))[0] ?? ''
    assert.match(message, /やぶみちゃんです/)
    assert.match(message, /\(ping\|count/)
    // 前の版は20行。見出しと新しいcommandを足しても、数行の増加にとどめる
    assert.ok(message.split('\n').length <= 27, message)
  })

  it('天気を聞く言い方から場所と日を読み、天気図は天気図で答える', async () => {
    const places: string[] = []
    const row = (day: number) => ({
      date: new Date(`2026-07-${25 + day}T00:00:00+09:00`),
      minimumTemperature: '20',
      maximumTemperature: '30',
    })
    const weatherCommands = createWeatherCommands({
      locations: { find: async () => null },
      weather: {
        getForecast: async (place) => {
          places.push(place)
          return {
            locationTitle: place,
            shortForecasts: [0, 1].map((day) => ({
              ...row(day),
              weather: '晴れ',
              precipitationProbabilities: ['  0%'],
            })),
            longForecasts: [2, 3].map((day) => ({
              ...row(day),
              reliability: '-',
              precipitationProbability: '10',
              weatherCode: 100,
            })),
            shortForecastPoint: '弘前',
            longForecastPoint: ['青森', '行田'].includes(place) ? '弘前' : '青森',
            longForecastArea: { 帯広: '釧路・根室・十勝地方', 行田: '埼玉県' }[place] ?? null,
            overview: '概況',
          }
        },
        getWeatherMapUrl: async () => 'https://weather.example/map.png',
        getLatestHimawariTarget: async () => assert.fail(),
        renderHimawari: async () => assert.fail(),
        renderRadar: async () => assert.fail(),
      },
      logger: { info: () => undefined, error: () => undefined },
    })
    const ask = async (content: string) => {
      const replies = await execute(content, {
        commands: weatherCommands,
        now: new Date('2026-07-25T01:00:00+09:00'),
      })
      assert.equal(replies.length, 1, content)
      return replies[0] ?? ''
    }

    const usual = await ask('黒石の天気')
    assert.equal(
      usual,
      [
        '黒石の天気です！ (気象庁情報)',
        '2026-07-25 20/30 晴れ',
        '降水確率:   0%',
        '2026-07-26 20/30 晴れ',
        '降水確率:   0%',
        '気温は弘前の予想です',
        '---------------',
        '2026-07-27 (-) 20/30 10% 晴',
        '2026-07-28 (-) 20/30 10% 晴',
        '気温は青森の予想です',
        '---------------',
        '概況',
      ].join('\n')
    )
    const tomorrow =
      '黒石の天気です！ (気象庁情報)\n2026-07-26 20/30 晴れ\n降水確率:   0%\n気温は弘前の予想です'
    const dayAfter =
      '黒石の天気です！ (気象庁情報)\n2026-07-27 (-) 20/30 10% 晴\n気温は青森の予想です'
    const today =
      '黒石の天気です！ (気象庁情報)\n2026-07-25 20/30 晴れ\n降水確率:   0%\n気温は弘前の予想です'
    const threeDaysLater = dayAfter.replace('2026-07-27', '2026-07-28')
    const cases: Array<[content: string, expected: string]> = [
      ['明日の黒石の天気', tomorrow],
      ['黒石の明日の朝の天気は？', tomorrow],
      ['明日 黒石の天気', tomorrow],
      ['黒石 明日の天気', tomorrow],
      ['weather forecast 明日の黒石', tomorrow],
      ['やぶみちゃん、あさっての黒石の天気', dayAfter],
      ['今日明日の黒石の天気', usual],
      ['週末の黒石の天気', usual],
      ['土曜日の黒石の天気', usual],
      ['今日は寒いね、黒石の天気教えて', usual],
      ['朝の黒石の天気', usual],
      ['黒石（明日）の天気', tomorrow],
      ['（明日の黒石の天気）', tomorrow],
      ['今日 明日 黒石の天気', usual],
      ['今日の黒石の天気', today],
      ['きょうの黒石の天気', today],
      ['黒石のきょうの天気', today],
      ['あすの黒石の天気', tomorrow],
      ['黒石のあすの天気', tomorrow],
      ['あす 黒石の天気', tomorrow],
      ['黒石 あすの天気', tomorrow],
      ['あすの朝の黒石の天気', tomorrow],
      ['あす朝の黒石の天気', tomorrow],
      ['黒石のあす朝の天気', tomorrow],
      ['weather forecast あすの黒石', tomorrow],
      ['あしたの黒石の天気', tomorrow],
      ['黒石のあしたの天気', tomorrow],
      ['明後日の黒石の天気', dayAfter],
      ['黒石のあさっての天気', dayAfter],
      ['しあさっての黒石の天気', threeDaysLater],
      ['黒石の明明後日の天気', threeDaysLater],
      ['明々後日の黒石の天気', threeDaysLater],
      ['きょう あす 黒石の天気', usual],
      ['黒石の天気は？ 弘前の天気は？', usual],
      ['黒石の天気\n明日の弘前の天気', usual],
    ]
    for (const [content, expected] of cases) assert.equal(await ask(content), expected, content)
    assert.deepEqual([...new Set(places)], ['黒石'])

    // 5時から11時は「明後日」も週間予報だけになる
    assert.equal(
      await ask('明後日の帯広の天気'),
      '帯広の天気です！ (気象庁情報)\n2026-07-27 (-) 20/30 10% 晴\n週間予報は釧路・根室・十勝地方、気温は青森の予想です'
    )

    // 前半と後半が同じ地点なら、全体の答えでは地点を繰り返さない
    assert.match(await ask('行田の天気'), /\n週間予報は埼玉県の予報です\n/)
    assert.match(await ask('明後日の行田の天気'), /\n週間予報は埼玉県、気温は弘前の予想です$/)

    // 前半と後半が同じ地点でも、後半の1日だけなら地点名を添える
    assert.match(await ask('明後日の青森の天気'), /気温は弘前の予想です$/)

    places.length = 0
    const names =
      '飛鳥 あすか あすか野 あすなろ きょうと きょうとし 明日香村 明日風 朝日町 夜須町 夜の森 今の浦 今治 日光 四日市 府中（広島）'.split(
        ' '
      )
    for (const name of names) await ask(`${name}の天気`)
    await ask('weather forecast 東京都 新宿区')
    assert.deepEqual(places, [...names, '東京都 新宿区'])

    places.length = 0
    for (const phrase of [
      '今の浦安',
      '今の浦和',
      '明日風間浦',
      '夜の森岡',
      '明日の夜の森',
      '今の今の浦',
    ]) {
      await ask(`${phrase}の天気`)
    }
    assert.deepEqual(places, ['浦安', '浦和', '風間浦', '森岡', '夜の森', '今の浦'])

    assert.equal(await ask('今日の天気'), '場所が不明です…')
    assert.equal(await ask('nostr:npub1abc 明日の天気'), '場所が不明です…')
    assert.equal(await ask('東京の天気図'), '現在の天気図です！\nhttps://weather.example/map.png')
  })

  it('長い文でも、場所と天気の問いに時間をかけずに答える', async () => {
    const long = 'あ'.repeat(60_000)
    const startedAt = performance.now()
    assert.deepEqual(await execute(`${long} 東京はどこ`), ['東京は東京都にあるみたいです！'])
    assert.deepEqual(await execute(`${long} 東京の天気`), ['知らない場所です…'])
    await execute(`${long}の天気図`)
    assert.ok(performance.now() - startedAt < 3_000)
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

  it('画像の作成が混み合っていたら、そう答えてlogには残さない', async () => {
    const errors: unknown[] = []
    const busy = async () => Promise.reject(new ServiceBusyError())
    const weatherCommands = createWeatherCommands({
      locations: { find: async () => null },
      weather: {
        getForecast: async () => null,
        getWeatherMapUrl: async () => '',
        getLatestHimawariTarget: async () => ({
          baseTime: '20260725000000',
          validTime: '20260725000000',
          observedAt: new Date('2026-07-25T00:00:00+09:00'),
        }),
        renderHimawari: busy,
        renderRadar: busy,
      },
      logger: { info: () => undefined, error: (message) => errors.push(message) },
    })
    for (const content of ['ひまわり', 'weather radar 東京']) {
      assert.deepEqual(await execute(content, { commands: weatherCommands }), [
        '画像の作成が混み合っています…\n少し待ってからもう一度試してください！',
      ])
    }
    assert.deepEqual(errors, [])
  })
})

async function execute(
  content: string,
  options: {
    user?: ReturnType<typeof createDefaultUserState>
    commands?: ReturnType<typeof createAccessCommands>
    system?: ReturnType<typeof createDefaultSystemState>
    now?: Date
  } = {}
): Promise<string[]> {
  const replies: string[] = []
  await dispatchCommands(options.commands ?? commands, {
    event: event(content),
    system: options.system ?? createDefaultSystemState(),
    user: options.user ?? createDefaultUserState(),
    clock: {
      now: () => options.now ?? new Date(1_000_000),
      unixTime: () => 1_000,
    },
    random: { next: () => 0 },
    reply: async (message) => {
      replies.push(message)
    },
    react: async () => undefined,
    requestShutdown: () => undefined,
    saveState: () => undefined,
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
