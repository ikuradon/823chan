import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { formatHelp } from '@/features/basic/help.js'
import { createCommandRegistry } from '@/features/registry.js'

describe('command registry', () => {
  const commands = createCommandRegistry({
    basic: {
      blockHeight: { getBlockHeight: async () => 1 },
      reactions: { randomEmoji: () => '⭐' },
    },
    access: { adminHex: '' },
    currency: {
      rates: { getRates: async () => ({ btc2usd: 100, btc2jpy: 15_000 }) },
      logger: { info: () => undefined, error: () => undefined },
    },
    reminder: { logger: { info: () => undefined, error: () => undefined } },
    search: {
      calculator: { calculate: async () => '0' },
      search: { search: async () => ({ status: 'found', noteIds: [] }) },
    },
    weather: {
      locations: { find: async () => null },
      weather: {
        getForecast: async () => null,
        getWeatherMapUrl: async () => '',
        getLatestHimawariTarget: async () => ({
          baseTime: '',
          validTime: '',
          observedAt: new Date(0),
        }),
        renderHimawari: async (target) => ({ target, url: '' }),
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

  it('現行command順を名前付き定義で維持する', () => {
    assert.deepEqual(
      commands.map((command) => command.name),
      [
        'ping',
        'dice-multi',
        'dice-single',
        'reaction',
        'count',
        'login-bonus',
        'unix-time',
        'block-height',
        'fiat-conversion',
        'sat-conversion',
        'jpy-conversion',
        'usd-conversion',
        'reminder',
        'location',
        'location-alias',
        'weather',
        'weather-forecast-alias',
        'weather-map-alias',
        'weather-himawari-alias',
        'calculator',
        'passport',
        'search',
        'user-info',
        'relay-status',
        'push-settings',
        'reboot',
        'help',
      ]
    )
  })

  it('command名が一意でhelp metadataが表示へ反映される', () => {
    assert.equal(new Set(commands.map((command) => command.name)).size, commands.length)
    const help = formatHelp(
      {
        clock: {
          now: () => new Date('2026-07-25T12:00:00+09:00'),
          unixTime: () => 0,
        },
      },
      commands
    )
    for (const entry of commands.flatMap((command) =>
      command.help === undefined ? [] : [command.help]
    )) {
      assert.match(help, new RegExp(escapeRegExp(entry.usage)))
    }
  })

  it('command aliasをregistry entryへ対応付ける', () => {
    const cases: Array<[content: string, names: string[]]> = [
      ['ping', ['ping']],
      ['dice 2d6', ['dice-multi', 'dice-single']],
      ['ふぁぼ', ['reaction']],
      ['カウント', ['count']],
      ['ログボ', ['login-bonus']],
      ['unixtime', ['unix-time']],
      ['blocktime', ['block-height']],
      ['fiatconv jpy 100', ['fiat-conversion']],
      ['satconv 100', ['sat-conversion']],
      ['jpyconv 100', ['jpy-conversion']],
      ['usdconv 100', ['usd-conversion']],
      ['remind list', ['reminder']],
      ['location 東京', ['location']],
      ['東京はどこ', ['location-alias']],
      ['weather forecast 東京', ['weather']],
      ['東京の天気', ['weather-forecast-alias']],
      ['天気図', ['weather-map-alias']],
      ['東京の天気図', ['weather-map-alias']],
      ['明日は晴れるかな', []],
      ['天気がいい', []],
      ['ひまわり', ['weather-himawari-alias']],
      ['calc 1+1', ['calculator']],
      ['許可証', ['passport']],
      ['search keyword', ['search']],
      ['情報', ['user-info']],
      ['ステータス', ['relay-status']],
      ['push note on', ['push-settings']],
      ['再起動', ['reboot']],
      ['ヘルプ', ['help']],
    ]

    for (const [content, expectedNames] of cases) {
      assert.deepEqual(
        commands
          .filter((command) => command.match(content) !== null)
          .map((command) => command.name),
        expectedNames,
        content
      )
    }
  })
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
