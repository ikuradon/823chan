import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { formatHelp } from '@/features/basic/help.js'
import { createDefaultSystemState, createDefaultUserState } from '@/core/state.js'
import { createCommandRegistry } from '@/features/registry.js'

describe('command registry', () => {
  const forgotten: string[] = []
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
    botPublicKey: '',
    relayQuery: {
      scan: async () => [],
      count: async () => 0,
      metadata: async () => null,
    },
    holidays: { getHolidays: async () => [] },
    personalData: {
      forgottenList: {
        append: (pubkey, at) => void forgotten.push(`${pubkey} ${at}`),
        appendErased: (_pubkey, _at, erasedAt) => void forgotten.push(`done ${erasedAt}`),
      },
      backupKeptDays: 9,
    },
    logger: { info: () => undefined, error: () => undefined },
  })

  it('名簿と、控えを残す日数の設定を「わたしを忘れて」に渡す', async () => {
    const replies: string[] = []
    const forget = commands.find(({ name }) => name === 'forget-me')
    await forget?.match('わたしを忘れて はい')?.execute({
      event: { id: '', pubkey: 'me', kind: 1, content: '', tags: [], created_at: 0, sig: '' },
      system: createDefaultSystemState(),
      user: createDefaultUserState(),
      clock: { now: () => new Date(5_000), unixTime: () => 5 },
      random: { next: () => 0 },
      reply: async (content) => void replies.push(content),
      react: async () => undefined,
      requestShutdown: () => undefined,
      saveState: () => undefined,
    })
    assert.deepEqual(forgotten, ['me 5', 'done 5'])
    assert.match(replies.join(), /最長9日残ることがあり/)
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
        'todo',
        'memo',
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
        'choose',
        'order',
        'nostr-id',
        'holiday',
        'personal-data',
        'forget-me',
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
      ['10分後に教えて ラーメン', ['reminder']],
      ['明日の7時に知らせて！', ['reminder']],
      ['10分後に教えて もらい物を返す', ['reminder']],
      ['選んで ラーメン カレー', ['choose']],
      ['@やぶみちゃん 選んで\nラーメン\nカレー', ['choose']],
      ['順番 A、B、C', ['order']],
      [`これなに nostr:note1${'q'.repeat(58)}`, ['nostr-id']],
      ['unixtime 1798636800', ['unix-time']],
      ['次の祝日', ['holiday']],
      ['次の祝日はいつ？', ['holiday']],
      ['GWまであと何日', ['holiday']],
      ['やぶみちゃん、こどもの日まで何日？', ['holiday']],
      ['remind 毎週月曜の8時 ゴミ出し', ['reminder']],
      ['毎週月曜の8時に教えて ゴミ出し', ['reminder']],
      ['毎朝7時に起こして', ['reminder']],
      ['毎朝午前7時に起こして', ['reminder']],
      ['10分後に教えて といれ掃除', ['reminder']],
      ['todo', ['todo']],
      ['TODO: 牛乳を買う', ['todo']],
      ['やぶみちゃん todo1できた！', ['todo']],
      ['todo 1 できた', ['todo']],
      ['メモ', ['memo']],
      ['メモ 探して 型番', ['memo']],
      ['メモ したいことリスト', ['memo']],
      ['メモ とても大事な話', ['memo']],
      ['わたしのデータ', ['personal-data']],
      ['私のデータを教えて！', ['personal-data']],
      ['わたしを忘れて', ['forget-me']],
      ['わたしを忘れて はい', ['forget-me']],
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

  it('会話の中の似た言葉には、新しいcommandは反応しない', () => {
    const added = [
      'reminder',
      'todo',
      'memo',
      'choose',
      'order',
      'nostr-id',
      'holiday',
      'personal-data',
      'forget-me',
    ]
    for (const content of [
      '好きなの選んで',
      '選んで',
      '選んで！',
      '選んでくれてありがとう',
      '選んで よかった',
      'どれか選んで ラーメンとか',
      '順番',
      '順番待ち',
      '順番 守って',
      '順番に並んで',
      'これなに？',
      'これなに',
      'これなに？ すごい',
      'これ何 https://example.com/note1',
      `nostr:note1${'q'.repeat(58)} これ見て`,
      '祝日だ',
      '祝日がほしい',
      '次の祝日は旅行に行く',
      '次の祝日まで働く',
      'GWまであと何日だっけって聞かれた',
      '給料日まであと何日',
      '誕生日まであと何日',
      'GW楽しみ',
      'わたしのデータが消えた',
      'あなたのデータ',
      'nostr:npub1qqqqqqqq のデータ',
      'データ',
      'わたしを忘れてください、さようなら',
      'わたしを忘れないで',
      '傘を忘れて はい',
      '教えて',
      '明日教えて',
      'あとで教えて',
      '来週教えて',
      '明日の天気を教えて',
      '10分後に教えてもらった',
      '10分後に出る',
      '7時に起きた',
      '7時に集合ね、場所は教えて',
      '3日に教えてくれた',
      'それは10分後に教えて',
      'リマインドして',
      '8時に起こして もらった',
      '1週間後に通知',
      '3日後に通知です。',
      '明日の7時に起こしてくれ、と言われた',
      '@ともだち 10分後に教えて',
      '45分に教えて',
      '選んで よかった です',
      '順番 が 大事',
      ...['todoって何？', 'todoリスト作った', '今日のtodo終わった', 'todoが多い', 'todo は 大事'],
      ...[
        'todo ありがとう！',
        'todoアプリ',
        'todo2つ',
        'my todo list',
        'todos',
        'できた！',
        '1 できた',
      ],
      ...[
        'ケーキできた',
        'メモした',
        'メモ帳買った',
        'メモ取っといて',
        'メモ して',
        'メモ ありがとう',
      ],
      ...[
        'メモ とって！',
        'これメモしといて',
        '買い物メモ',
        'メモリ増やした',
        'メモメモ',
        'memory 足りない',
      ],
      ...[
        'メモ って便利',
        'メモ、よろしく',
        '毎週',
        '毎週楽しみ',
        '毎週月曜は憂鬱',
        '毎週月曜 ゴミ出し',
      ],
      ...[
        '毎日教えて',
        '毎朝起こして',
        '毎朝7時に起きてる',
        '毎日7時に教えてくれた',
        '毎月10日は給料日',
      ],
      ...['平日の8時に集合', '平日つらい', '毎週月曜の8時', '毎日お知らせして'],
      ...['毎日8時に起こして！って言ってた', '毎朝7時に起こしてくれ！とは言わない'],
      ...['明日7時に起こして。といったら怒られた', '10分後に教えて！といいながら寝た'],
    ]) {
      const names = commands.filter((command) => command.match(content)).map(({ name }) => name)
      assert.deepEqual(
        names.filter((name) => added.includes(name)),
        [],
        content
      )
    }
  })

  it('長い文でも、すぐに見分け終える', () => {
    const heads = ['', 'a', 'remind ', 'わたしを忘れて', 'わたしのデータ', '選んで', '順番 ']
    heads.push(
      'これなに',
      '次の祝日',
      'GWまであと',
      'unixtime ',
      'todo ',
      'メモ ',
      'メモ 1',
      '毎週月',
      '明日の7時に',
      '10分後に教えて'
    )
    for (const head of heads) {
      for (const filler of [
        ' ',
        '\n',
        '。',
        '、',
        '1',
        'に',
        '一',
        ' a',
        'npub1qqqqqq',
        '@a ',
        '823 ',
      ]) {
        const content = `${head}${filler.repeat(Math.floor(64_000 / filler.length))}x`
        const started = performance.now()
        for (const command of commands) command.match(content)
        const elapsed = performance.now() - started
        assert.ok(elapsed < 1_000, `${head}${filler}: ${elapsed}ms`)
      }
    }
  })
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
