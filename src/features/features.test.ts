import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { parseBoolean } from '@/features/access/commands.js'
import { btcToSatoshi, satoshiToBitcoin } from '@/features/currency/commands.js'
import { countUserEvents, generateRanking } from '@/features/relay-stats/commands.js'
import { executeReminderCommand } from '@/features/reminder/commands.js'
import { formatForecast } from '@/features/weather/commands.js'

describe('feature pure functions', () => {
  it('boolean aliasを解釈する', () => {
    for (const value of ['enable', 'on', 'true', '1']) {
      assert.equal(parseBoolean(value), true)
    }
    for (const value of ['disable', 'off', 'false', '0']) {
      assert.equal(parseBoolean(value), false)
    }
    assert.equal(parseBoolean(1), true)
    assert.equal(parseBoolean(0), false)
    assert.throws(() => parseBoolean('unknown'))
  })

  it('BTCとsatoshiを相互変換する', () => {
    assert.equal(btcToSatoshi(1), 100_000_000)
    assert.equal(satoshiToBitcoin(100_000_000), 1)
  })

  it('user eventを件数順に集計する', () => {
    const counts = countUserEvents([
      event({ pubkey: 'first' }),
      event({ pubkey: 'second' }),
      event({ pubkey: 'first' }),
    ])
    assert.deepEqual(counts, [
      { pubkey: 'first', count: 2 },
      { pubkey: 'second', count: 1 },
    ])
  })

  it('ranking生成時に入力arrayを変更しない', async () => {
    const users = [{ pubkey: '01'.repeat(32), count: 2 }]
    const before = structuredClone(users)
    const ranking = await generateRanking(users, {
      scan: async () => [],
      count: async () => 0,
      metadata: async () => null,
    })

    assert.deepEqual(users, before)
    assert.match(ranking, /^🥇 2 nostr:npub/)
  })

  it('rankingは上位20件だけを生成する', async () => {
    const users = Array.from({ length: 21 }, (_, index) => ({
      pubkey: (index + 1).toString(16).padStart(64, '0'),
      count: 21 - index,
    }))
    const metadataRequests: string[] = []

    const ranking = await generateRanking(users, {
      scan: async () => [],
      count: async () => 0,
      metadata: async (pubkey) => {
        metadataRequests.push(pubkey)
        return null
      },
    })

    assert.equal(ranking.split('\n').length, 20)
    assert.deepEqual(
      metadataRequests,
      users.slice(0, 20).map((user) => user.pubkey)
    )
  })

  it('reminder listとdeleteをuser単位で処理する', () => {
    const eventId = '00'.repeat(32)
    const reminders = [
      {
        remindAt: Date.parse('2026-07-26T00:00:00+09:00'),
        eventId,
        eventPubkey: 'owner',
        eventKind: 1,
        eventTags: [],
        content: '',
      },
    ]
    const eventData = {
      id: eventId,
      pubkey: 'owner',
      kind: 1,
      content: '',
      tags: [],
    }

    assert.match(
      executeReminderCommand(
        'list',
        eventData,
        { reminders, repeats: [] },
        new Date('2026-07-25T00:00:00+09:00')
      ).content,
      /nostr:note/
    )
    assert.deepEqual(
      executeReminderCommand(
        `del ${eventId}`,
        eventData,
        { reminders, repeats: [] },
        new Date('2026-07-25T00:00:00+09:00')
      ).reminders,
      []
    )
  })

  it('長い文のreminderも、初めの部分から日時を読む', () => {
    const target = { id: '00'.repeat(32), pubkey: 'owner', kind: 1, content: '', tags: [] }
    const now = new Date('2026-07-25T00:00:00+09:00')
    const startedAt = performance.now()
    const long = executeReminderCommand(
      `tomorrow 7:00 ${'1 hour '.repeat(12_000)}`,
      target,
      { reminders: [], repeats: [] },
      now
    )
    assert.ok(performance.now() - startedAt < 3_000)
    assert.equal(long.reminders.length, 1)

    const message = 'お茶'.repeat(100)
    const { reminders } = executeReminderCommand(
      `tomorrow 7:00!!!${message}`,
      target,
      { reminders: [], repeats: [] },
      now
    )
    assert.equal(reminders[0]?.remindAt, Date.parse('2026-07-26T07:00:00+09:00'))
    assert.equal(reminders[0]?.content, message)
  })

  it('週間予報で補う日は、一次細分区域の地点の行より後に置く', () => {
    const row = (day: number) => ({
      date: new Date(`2026-07-${day}T00:00:00+09:00`),
      minimumTemperature: '--',
      maximumTemperature: '--',
      weather: '晴れ',
      precipitationProbabilities: ['  0%'],
    })
    const report = {
      locationTitle: '黒石',
      shortForecasts: [
        row(25),
        {
          ...row(27),
          weekly: {
            area: '津軽・下北',
            point: '青森',
            minimumTemperature: '20',
            maximumTemperature: '30',
            precipitationProbability: '10',
          },
        },
      ],
      longForecasts: [],
      shortForecastPoint: '弘前',
      longForecastPoint: '青森',
      longForecastArea: '津軽・下北',
      overview: null,
    }
    const supplemented = [
      '2026-07-27 --/-- 晴れ',
      '週間予報: 津軽・下北の降水確率 10% / 青森の気温 20/30',
    ]
    assert.deepEqual(formatForecast(report).split('\n').slice(1), [
      '2026-07-25 --/-- 晴れ',
      '降水確率:   0%',
      '気温は弘前の予想です',
      ...supplemented,
    ])
    // その日だけを聞かれたら、弘前の気温はないので地点の行もない
    const onlyThirdDay = { ...report, shortForecasts: report.shortForecasts.slice(1) }
    assert.deepEqual(formatForecast(onlyThirdDay).split('\n').slice(1), supplemented)
  })

  it('weather DTOを利用者向けmessageへ整形する', () => {
    const message = formatForecast({
      locationTitle: '東京',
      shortForecasts: [
        {
          date: new Date('2026-07-25T00:00:00+09:00'),
          minimumTemperature: '20',
          maximumTemperature: '30',
          weather: '晴',
          precipitationProbabilities: ['10%', '20%', '30%', '40%'],
        },
      ],
      longForecasts: [
        {
          date: new Date('2026-07-27T00:00:00+09:00'),
          reliability: 'A',
          minimumTemperature: '21',
          maximumTemperature: '31',
          precipitationProbability: '30',
          weatherCode: 100,
        },
      ],
      shortForecastPoint: null,
      longForecastPoint: null,
      longForecastArea: null,
      overview: '概況です',
    })

    assert.match(message, /東京の天気です/)
    assert.match(message, /2026-07-27 \(A\) 21\/31 30% 晴/)
    assert.match(message, /概況です/)
  })
})

function event(overrides: Partial<Event>): Event {
  return {
    id: 'event-id',
    pubkey: 'pubkey',
    kind: 1,
    content: '',
    tags: [],
    created_at: 1,
    sig: 'signature',
    ...overrides,
  }
}
