import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { AxiosInstance } from 'axios'
import sharp from 'sharp'

import type { ImageHost } from '@/adapters/http/image-host.js'
import { ServiceBusyError } from '@/ports/external-services.js'
import { JmaWeatherProvider } from '@/adapters/http/jma-weather.js'
import { formatForecast } from '@/features/weather/commands.js'
import type { LocationResult } from '@/ports/external-services.js'

interface Place extends LocationResult {
  reverse: unknown
}

/** 2026-12-26 11時発表の実際の応答と、その時に正しいと確かめた返信文。 */
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/jma-forecast.json', import.meta.url), 'utf8')
) as {
  documents: Record<string, unknown>
  tokyo05: unknown
  tokyo17: unknown
  places: Record<string, Place>
  answers: Record<string, string>
  tokyoAnswers: Record<'05' | '17', string>
}
/** 2026-12-30 17時発表の実際の応答。週間予報の区域が一次細分区域より広い所。 */
const wide = JSON.parse(
  readFileSync(new URL('../fixtures/jma-forecast-weekly-areas.json', import.meta.url), 'utf8')
) as { documents: Record<string, unknown>; places: Record<string, Place> }
const BOSAI = 'https://www.jma.go.jp/bosai/'
const tokyo = fixture.places['東京都千代田区'] ?? assert.fail()

/** 週間予報がないと現れる3日目の行を除く。 */
function withoutThirdDay(report: unknown): unknown {
  const copy = structuredClone(report) as { timeSeries: { timeDefines: string[] }[] }
  copy.timeSeries[0]?.timeDefines.splice(2)
  return copy
}

interface SetupOptions {
  documents?: Record<string, unknown>
  reverse?: unknown
  tile?: (url: string) => Promise<Buffer>
}

function setup({ documents = {}, reverse, tile }: SetupOptions = {}) {
  const state = { now: Date.parse('2026-12-26T12:30:00+09:00') }
  const requests: string[] = []
  const uploads: Buffer[] = []
  const errors: string[] = []
  const broken = new Map<string, unknown>()
  const all: Record<string, unknown> = { ...fixture.documents, ...documents }
  const http = {
    get: async (url: string, options?: { params?: { lon: number } }) => {
      requests.push(url)
      if (url.includes('LonLatToAddress')) {
        const place = Object.values({ ...wide.places, ...fixture.places }).find(
          ({ coordinates }) => coordinates[0] === options?.params?.lon
        )
        return { data: reverse ?? place?.reverse }
      }
      if (/\.(?:png|jpg)$/.test(url) && tile !== undefined) return { data: await tile(url) }
      if (broken.has(url.replace(BOSAI, ''))) return { data: broken.get(url.replace(BOSAI, '')) }
      const data = all[url.replace(BOSAI, '')]
      if (data === undefined) throw new Error(`404 ${url}`)
      return { data }
    },
  } as unknown as AxiosInstance
  const imageHost = {
    upload: async (_title: string, image: Buffer) => {
      uploads.push(image)
      return `https://images.example/${uploads.length}.webp`
    },
  } as unknown as ImageHost
  const weather = new JmaWeatherProvider(
    http,
    { find: async (name) => fixture.places[name] ?? wide.places[name] ?? null },
    imageHost,
    { now: () => new Date(state.now), unixTime: () => Math.floor(state.now / 1000) },
    { info: () => undefined, error: (message) => errors.push(message) }
  )
  const answer = async (name: string) => {
    const report = await weather.getForecast(name)
    return report === null ? null : formatForecast(report)
  }
  return { weather, answer, state, requests, uploads, errors, broken }
}

describe('JmaWeatherProvider forecast', () => {
  it('予報区・気温の地点・週間予報の区域をcodeで選ぶ', async () => {
    const { answer } = setup()
    for (const [name, expected] of Object.entries(fixture.answers)) {
      assert.equal(await answer(name), expected, name)
    }
  })

  it('発表時刻によって違う降水確率と気温の並びを読む', async () => {
    const file = 'forecast/data/forecast/130000.json'
    const morning = setup({ documents: { [file]: fixture.tokyo05 } })
    morning.state.now = Date.parse('2026-12-06T06:30:00+09:00')
    assert.equal(await morning.answer('東京都千代田区'), fixture.tokyoAnswers['05'])
    const evening = setup({ documents: { [file]: fixture.tokyo17 } })
    evening.state.now = Date.parse('2026-12-04T17:30:00+09:00')
    assert.equal(await evening.answer('東京都千代田区'), fixture.tokyoAnswers['17'])
  })

  it('一次細分区域をまたぐ市町村は、町名で予報区を分ける', async () => {
    const body = (name: string) => fixture.answers[name]?.split('\n').slice(1).join('\n')
    const [east, west] = [body('宮城県仙台市'), body('宮城県白石市')]
    const cases = [
      ['04101', '国分町三丁目', east],
      ['04101', '作並', west],
      ['04102', '五輪一丁目', east],
      ['04104', '長町南三丁目', east],
      ['04104', '秋保町湯元', west],
      ['04105', '泉中央二丁目', west],
      ['04215', '古川七日町', east],
      ['04215', '鳴子温泉', west],
    ]
    for (const [muniCd, lv01Nm, expected] of cases) {
      const { answer } = setup({ reverse: { results: { muniCd, lv01Nm } } })
      const text = (await answer('宮城県仙台市'))?.replace(/気温は.+の予想です\n/, '')
      assert.equal(text?.split('\n').slice(1).join('\n'), expected, `${muniCd} ${lv01Nm}`)
    }
  })

  it('区が載っていない政令市は、直前のcodeの市の予報区にする', async () => {
    const table = fixture.documents['common/const/area.json'] as Record<string, object>
    const { answer } = setup({
      reverse: { results: { muniCd: '04132', lv01Nm: '−' } },
      documents: {
        'common/const/area.json': {
          ...table,
          class20s: {
            '0411000': { name: '東の市', parent: '040011' },
            '0413001': { name: '西の市', parent: '040021' },
            '0414000': { name: '別の市', parent: '040011' },
          },
        },
      },
    })
    const answered = (await answer('宮城県仙台市'))?.split('\n')[1]
    assert.equal(answered, fixture.answers['宮城県白石市']?.split('\n')[1])
  })

  it('市町村のない所と、表にない市町村は知らない場所とする', async () => {
    for (const reverse of [{}, { results: { muniCd: '01695' } }]) {
      assert.equal(await setup({ reverse }).answer('東京都千代田区'), null)
    }
  })

  it('200で返ったHTMLや形の違うJSONをcacheしない', async () => {
    const paths = [
      'common/const/area.json',
      'forecast/const/forecast_area.json',
      'forecast/const/week_area05.json',
      'forecast/const/week_area.json',
      'forecast/data/forecast/130000.json',
    ]
    for (const path of paths) {
      for (const body of ['<html>maintenance</html>', {}, [], { message: 'error' }]) {
        const { answer, broken } = setup()
        broken.set(path, body)
        await assert.rejects(answer('東京都千代田区'), Error, path)
        broken.clear()
        assert.equal(await answer('東京都千代田区'), fixture.answers['東京都千代田区'], path)
      }
    }
  })

  it('週間予報の形が違う応答をcacheしない', async () => {
    const path = 'forecast/data/forecast/130000.json'
    const { answer, broken } = setup()
    broken.set(path, [(fixture.documents[path] as unknown[])[0], {}])
    await assert.rejects(answer('東京都千代田区'), /timeSeries/)
    broken.clear()
    assert.equal(await answer('東京都千代田区'), fixture.answers['東京都千代田区'])
  })

  it('同じ政令市の別の区にある地点は、名前を示さない', async () => {
    const table = fixture.documents['common/const/area.json'] as { class20s: object }
    const { weather } = setup({
      reverse: { results: { muniCd: '04207', lv01Nm: '−' } },
      documents: {
        'common/const/area.json': {
          ...table,
          class20s: {
            ...table.class20s,
            '0420600': { name: '白石市東区', parent: '040021' },
            '0420700': { name: '白石市西区', parent: '040021' },
          },
        },
      },
    })
    assert.equal((await weather.getForecast('宮城県白石市'))?.shortForecastPoint, null)
  })

  it('どの時刻でも、今日から週末まで抜けも昨日もなく並べる', async () => {
    const file = 'forecast/data/forecast/130000.json'
    const cases = [
      [fixture.tokyo05, '2026-12-06T05:30:00+09:00'],
      [fixture.tokyo05, '2026-12-06T10:30:00+09:00'],
      [fixture.documents[file], '2026-12-26T12:30:00+09:00'],
      [fixture.tokyo17, '2026-12-04T17:30:00+09:00'],
      [fixture.tokyo17, '2026-12-04T23:59:00+09:00'],
      [fixture.tokyo17, '2026-12-05T00:00:00+09:00'],
      [fixture.tokyo17, '2026-12-05T04:59:00+09:00'],
    ] as const
    for (const [report, time] of cases) {
      const { weather, state } = setup({ documents: { [file]: report } })
      state.now = Date.parse(time)
      const forecast = await weather.getForecast('東京都千代田区')
      const dates = [...(forecast?.shortForecasts ?? []), ...(forecast?.longForecasts ?? [])].map(
        ({ date }) =>
          Math.floor(
            (date.getTime() - Date.parse(`${time.slice(0, 10)}T00:00:00+09:00`)) / 86_400_000
          )
      )
      assert.ok(dates.length >= 7, time)
      assert.deepEqual(dates, [...dates.keys()], time)
    }
  })

  /** `time` に見える、`date` の行（週間予報で補う行はその次の行も）。 */
  async function rowsAt(
    time: string,
    name: string,
    date: string,
    documents: Record<string, unknown> = wide.documents
  ) {
    const { answer, state } = setup({ documents })
    state.now = Date.parse(time)
    const lines = (await answer(name))?.split('\n') ?? []
    const index = lines.findIndex((line) => line.startsWith(date))
    return lines.slice(index, index + (/^(?:降水|週間)/.test(lines[index + 1] ?? '') ? 2 : 1))
  }

  it('週間予報の区域が違えば、聞かれた場所の天気を残し、週間の値は区域と地点の名前つきで補う', async () => {
    const cases = {
      // 週間予報は釧路の「雪か雨後曇」
      北海道帯広市: [
        '2027-01-01 --/-- くもり　一時　雪　で　ふぶく',
        '週間予報: 釧路・根室・十勝地方の降水確率 60% / 釧路の気温 -12/4',
      ],
      北海道釧路市: [
        '2027-01-01 --/-- 雪か雨　後　くもり',
        '週間予報: 釧路・根室・十勝地方の降水確率 60% / 釧路の気温 -12/4',
      ],
      奈良県: ['2027-01-01 --/-- くもり', '週間予報: 奈良県の降水確率 40% / 奈良の気温 2/9'],
      奈良県十津川村: [
        '2027-01-01 --/-- くもり',
        '週間予報: 奈良県の降水確率 40% / 奈良の気温 2/9',
      ],
      // 週間予報は大分市などの「曇時々晴」
      大分県日田市: [
        '2027-01-01 --/-- くもり　時々　雪か雨',
        '週間予報: 大分県の降水確率 30% / 大分の気温 2/12',
      ],
      大分県佐伯市: [
        '2027-01-01 --/-- 晴れ　時々　くもり',
        '週間予報: 大分県の降水確率 30% / 大分の気温 2/12',
      ],
    }
    for (const [name, expected] of Object.entries(cases)) {
      assert.deepEqual(await rowsAt('2026-12-30T17:30:00+09:00', name, '2027-01-01'), expected)
    }
  })

  /** 5時発表の形: 府県天気予報は今日と明日だけ、週間予報は前日17時のまま。 */
  function morningDocuments(): Record<string, unknown> {
    const file = 'forecast/data/forecast/014100.json'
    const [short, weekly] = structuredClone(wide.documents[file]) as [
      { reportDatetime: string; timeSeries: Record<string, unknown>[] },
      unknown,
    ]
    const [weather, pops, temps] = short.timeSeries as [
      { timeDefines: string[]; areas: Record<string, string[]>[] },
      { timeDefines: string[]; areas: { pops: string[] }[] },
      unknown,
    ]
    weather.timeDefines = ['2026-12-31T05:00:00+09:00', '2027-01-01T00:00:00+09:00']
    for (const area of weather.areas) {
      area.weathers?.shift()
      area.weatherCodes?.shift()
    }
    pops.timeDefines = ['06', '12', '18']
      .map((hour) => `2026-12-31T${hour}:00:00+09:00`)
      .concat(['00', '06', '12', '18'].map((hour) => `2027-01-01T${hour}:00:00+09:00`))
    for (const area of pops.areas) area.pops = ['10', '50', '60', '70', '60', '50', '40']
    return {
      ...wide.documents,
      [file]: [
        {
          ...short,
          reportDatetime: '2026-12-31T05:00:00+09:00',
          timeSeries: [weather, pops, temps],
        },
        weekly,
      ],
    }
  }

  it('発表の前後と0時を過ぎても、府県天気予報にある日は聞かれた場所の天気にする', async () => {
    const day = '2027-01-01'
    const evening = await rowsAt('2026-12-30T17:00:00+09:00', '北海道帯広市', day)
    assert.match(evening[0] ?? '', /ふぶく$/)
    // 0時からは17時発表の3日目が「明日」になる
    for (const time of ['2026-12-30T23:59', '2026-12-31T00:00', '2026-12-31T04:59']) {
      assert.deepEqual(await rowsAt(`${time}:00+09:00`, '北海道帯広市', day), evening, time)
    }

    const morning = morningDocuments()
    for (const time of ['2026-12-31T05:00', '2026-12-31T10:59']) {
      const at = (date: string) => rowsAt(`${time}:00+09:00`, '北海道帯広市', date, morning)
      assert.deepEqual(await at(day), [
        '2027-01-01 --/-- くもり　一時　雪　で　ふぶく',
        '降水確率:  70% /  60% /  50% /  40%',
      ])
      assert.deepEqual(await at('2027-01-02'), ['2027-01-02 (A) -8/-2 20% 晴時々曇'])
    }

    // 11時発表（12月26日）
    assert.deepEqual(await rowsAt('2026-12-26T11:00:00+09:00', '北海道帯広市', '2026-12-28', {}), [
      '2026-12-28 --/-- くもり　時々　雪',
      '週間予報: 釧路・根室・十勝地方の降水確率 50% / 釧路の気温 -13/-4',
    ])
  })

  it('週間予報の区域が同じなら、天気が違うときだけ新しい発表の方を使う', async () => {
    const file = 'forecast/data/forecast/130000.json'
    const row = async (issued: string, code: string, weather: string) => {
      const documents = structuredClone(fixture.documents[file]) as [
        {
          reportDatetime: string
          timeSeries: { areas: { weatherCodes: string[]; weathers: string[] }[] }[]
        },
        unknown,
      ]
      documents[0].reportDatetime = issued
      const area = documents[0].timeSeries[0]?.areas[0] ?? assert.fail()
      area.weatherCodes[2] = code
      area.weathers[2] = weather
      return rowsAt('2026-12-26T15:00:00+09:00', '東京都千代田区', '2026-12-28', {
        [file]: documents,
      })
    }
    const weekly = ['2026-12-28 (-) 0/10 10% 晴']
    const corrected = ['2026-12-28 --/-- 雨', '週間予報: 東京地方の降水確率 10% / 東京の気温 0/10']
    assert.deepEqual(await row('2026-12-26T14:00:00+09:00', '100', '晴れ'), weekly)
    assert.deepEqual(await row('2026-12-26T14:00:00+09:00', '300', '雨'), corrected)
    assert.deepEqual(await row('2026-12-26T11:00:00+09:00', '300', '雨'), corrected)
    assert.deepEqual(await row('2026-12-26T05:00:00+09:00', '300', '雨'), weekly)
  })

  /** 1行目と、週間予報の後の行。 */
  async function namesAt(time: string, name: string, documents = wide.documents) {
    const { answer, state } = setup({ documents })
    state.now = Date.parse(time)
    const lines = (await answer(name))?.split('\n') ?? []
    const last = lines.findLastIndex((line) => /^\d{4}-/.test(line))
    return [
      lines[0]?.replace(/の天気です！ \(気象庁情報\)$/, ''),
      lines[last + 1]?.startsWith('---') ? undefined : lines[last + 1],
    ]
  }

  it('週間予報の区域が聞かれた場所と違えば、週間予報の後に区域を示す', async () => {
    const cases = {
      北海道帯広市: '週間予報は釧路・根室・十勝地方、気温は釧路の予想です',
      北海道釧路市: '週間予報は釧路・根室・十勝地方の予報です',
      岩手県宮古市: '週間予報は沿岸の予報です',
      // 地名から県が分からなければ県名を付ける
      宮古駅: '週間予報は岩手県沿岸の予報です',
      大分県佐伯市: '週間予報は大分県、気温は大分の予想です',
    }
    for (const time of ['2026-12-30T17:30:00+09:00', '2026-12-31T00:30:00+09:00']) {
      for (const [name, expected] of Object.entries(cases)) {
        assert.deepEqual(await namesAt(time, name), [name, expected], `${time} ${name}`)
      }
    }
    assert.deepEqual(
      await namesAt('2026-12-31T06:00:00+09:00', '北海道帯広市', morningDocuments()),
      ['北海道帯広市', cases.北海道帯広市]
    )
    assert.equal(
      (await rowsAt('2026-12-30T17:30:00+09:00', '宮古駅', '2027-01-01'))[1],
      '週間予報: 岩手県沿岸の降水確率 60% / 宮古の気温 -5/7'
    )
  })

  it('都道府県を聞かれたら、予報が一部のものであるときだけ区域を添える', async () => {
    const time = '2026-12-30T17:30:00+09:00'
    assert.deepEqual(await namesAt(time, '北海道'), [
      '北海道（石狩地方）',
      '週間予報は石狩・空知・後志地方の予報です',
    ])
    assert.deepEqual(await namesAt(time, '奈良県'), [
      '奈良県（北部）',
      '週間予報は奈良県の予報です',
    ])
    assert.deepEqual(await namesAt(time, '岩手県'), ['岩手県（内陸）', undefined])
    assert.deepEqual(await namesAt(time, '大阪府'), ['大阪府', undefined])
    const prefecture = async (title: string, base: string) => {
      const place = fixture.places[base] ?? assert.fail()
      fixture.places[title] = { ...place, title }
      const { weather } = setup()
      const report = await weather.getForecast(title)
      delete fixture.places[title]
      return report?.locationTitle
    }
    assert.equal(await prefecture('東京都', '東京都千代田区'), '東京都（東京地方）')
    assert.equal(await prefecture('沖縄県', '沖縄県那覇市'), '沖縄県（本島中南部）')
  })

  it('季節によって週間予報の区域が県全体にまとまれば、一次細分区域の天気を残す', async () => {
    const file = 'forecast/data/forecast/040000.json'
    const documents = structuredClone(fixture.documents[file]) as [
      unknown,
      { timeSeries: { areas: { area: { code: string; name: string } }[] }[] },
    ]
    const [weekly] = documents[1].timeSeries
    // 東部の行だけを残して宮城県とする
    weekly?.areas.splice(1)
    Object.assign(weekly?.areas[0]?.area ?? assert.fail(), { code: '040000', name: '宮城県' })
    const rows = await rowsAt('2026-12-26T12:30:00+09:00', '宮城県白石市', '2026-12-28', {
      [file]: documents,
    })
    assert.deepEqual(rows, [
      '2026-12-28 --/-- くもり　一時　雪',
      '週間予報: 宮城県の降水確率 40% / 仙台の気温 -1/8',
    ])
  })

  it('補う週間予報の値が欠けていれば、ある値だけを書く', async () => {
    const file = 'forecast/data/forecast/014100.json'
    const row = async (pop: string, temperature: string) => {
      const documents = structuredClone(wide.documents[file]) as [
        unknown,
        { timeSeries: { areas: Record<string, string[]>[] }[] },
      ]
      const [weather, temperatures] = documents[1].timeSeries.map(({ areas }) => areas[0])
      if (weather?.pops) weather.pops[1] = pop
      if (temperatures?.tempsMin) temperatures.tempsMin[1] = temperature
      if (temperatures?.tempsMax) temperatures.tempsMax[1] = temperature
      const rows = await rowsAt('2026-12-30T17:30:00+09:00', '北海道帯広市', '2027-01-01', {
        ...wide.documents,
        [file]: documents,
      })
      return rows[1]
    }
    assert.equal(await row('60', ''), '週間予報: 釧路・根室・十勝地方の降水確率 60%')
    assert.equal(await row('', '3'), '週間予報: 釧路の気温 3/3')
    assert.equal(await row('', ''), '降水確率: ---- / ---- / ---- / ----')
  })

  it('週間予報がなければ、明後日は府県天気予報の天気を使う', async () => {
    const file = 'forecast/data/forecast/130000.json'
    const [short] = fixture.documents[file] as unknown[]
    const { weather } = setup({ documents: { [file]: [short] } })
    const forecast = await weather.getForecast('東京都千代田区')
    assert.equal(forecast?.shortForecasts.length, 3)
    assert.equal(forecast?.shortForecasts[2]?.maximumTemperature, '--')
    assert.notEqual(forecast?.shortForecasts[2]?.weather, '--')
  })

  it('同じ予報区の中で最も近い地点の気温を使い、別の市町村なら地点名を示す', async () => {
    const at = async (title: string, coordinates: [number, number], muniCd: string) => {
      fixture.places[title] = { title, coordinates, reverse: { results: { muniCd, lv01Nm: '−' } } }
      const { weather } = setup()
      const report = await weather.getForecast(title)
      delete fixture.places[title]
      return [
        report?.shortForecasts[1]?.minimumTemperature,
        report?.shortForecastPoint,
        report?.longForecastPoint,
      ]
    }
    assert.deepEqual(await at('青森県弘前市', [140.4641, 40.6031], '02202'), ['-6', null, '青森'])
    assert.deepEqual(await at('青森県黒石市', [140.5945, 40.6425], '02204'), ['-6', '弘前', '青森'])
    assert.deepEqual(await at('青森県平内町', [140.9558, 40.9258], '02301'), ['-5', '青森', '青森'])
    assert.deepEqual(await at('東京都渋谷区', [139.6977, 35.6637], '13113'), ['1', '東京', '東京'])
    assert.deepEqual(await at('東京都', [139.6917, 35.6896], '13104'), ['1', null, null])
  })

  it('概況や週間予報がなくても、ある分を返す', async () => {
    const file = 'forecast/data/forecast/130000.json'
    const [short] = fixture.documents[file] as unknown[]
    const { answer, errors } = setup({
      documents: {
        [file]: [withoutThirdDay(short), { timeSeries: [] }],
        'forecast/data/overview_forecast/130000.json': undefined,
      },
    })
    const expected = fixture.answers['東京都千代田区']?.split('\n---------------')[0]
    assert.equal(await answer('東京都千代田区'), expected)
    assert.deepEqual(errors, ['天気概況の取得に失敗しました'])
  })

  it('対象地域がない予報は失敗にする', async () => {
    const { answer } = setup({
      documents: {
        'forecast/data/forecast/130000.json':
          fixture.documents['forecast/data/forecast/150000.json'],
      },
    })
    await assert.rejects(answer('東京都千代田区'), /対象地域 130010/)
  })

  it('同時の要求を共有し、予報は5分、区域の表は1日だけ使い回す', async () => {
    const { answer, state, requests } = setup()
    await Promise.all([answer('東京都千代田区'), answer('東京都千代田区')])
    assert.equal(requests.length, 7)
    state.now += 5 * 60_000 - 1
    await answer('東京都千代田区')
    assert.equal(requests.length, 7)
    state.now += 1
    await answer('東京都千代田区')
    assert.deepEqual(
      requests.slice(7).map((url) => url.split('/').at(-2)),
      ['forecast', 'overview_forecast']
    )
  })

  it('空の天気図一覧を拒否する', async () => {
    const { weather } = setup({
      documents: { 'weather_map/data/list.json': { near: { now: [] } } },
    })
    await assert.rejects(weather.getWeatherMapUrl(), /見つかりません/)
  })
})

describe('JmaWeatherProvider images', () => {
  const documents = {
    'jmatile/data/nowc/targetTimes_N1.json': [
      { basetime: '20261226033500', validtime: '20261226033500' },
      { basetime: '20261226033000', validtime: '20261226033000' },
    ],
  }
  const solid = (r: number, g: number, b: number, alpha: number) =>
    sharp({ create: { width: 256, height: 256, channels: 4, background: { r, g, b, alpha } } })
      .png()
      .toBuffer()

  it('雨雲はデータのある偶数zoomのtileを拡大して重ね、同時の要求では1枚だけ作る', async () => {
    const white = await solid(255, 255, 255, 1)
    const blue = await solid(0, 0, 255, 1)
    const clear = await solid(0, 0, 0, 0)
    const { weather, requests, uploads } = setup({
      documents,
      tile: async (url) => (url.includes('hrpns') ? blue : url.includes('mask') ? clear : white),
    })
    const images = await Promise.all([
      weather.renderRadar('東京都千代田区'),
      weather.renderRadar('東京都千代田区'),
    ])
    assert.deepEqual(images[0], {
      locationTitle: tokyo.title,
      url: 'https://images.example/1.webp',
    })
    assert.deepEqual(images[1], images[0])
    assert.equal(uploads.length, 1)

    const rain = requests.filter((url) => url.includes('hrpns'))
    assert.ok(rain.length >= 4)
    assert.ok(rain.every((url) => url.includes('/20261226033500/surf/hrpns/8/')))
    assert.equal(new Set(requests).size, requests.length)

    const { width, height } = await sharp(uploads[0]).metadata()
    assert.deepEqual([width, height], [1024, 1024])
    // 右下の出典を除き、隙間なく半透明に重なっている
    const { channels } = await sharp(
      await sharp(uploads[0])
        .extract({ left: 0, top: 0, width: 1024, height: 940 })
        .png()
        .toBuffer()
    ).stats()
    const [red, , blueChannel] = channels
    assert.ok((red?.min ?? 0) > 80 && (red?.max ?? 255) < 130, `${red?.min}-${red?.max}`)
    assert.ok((blueChannel?.min ?? 0) > 240)
    // 出典は明るい地に暗い文字
    const credit = await sharp(
      await sharp(uploads[0])
        .extract({ left: 500, top: 970, width: 500, height: 50 })
        .png()
        .toBuffer()
    ).stats()
    assert.ok((credit.channels[0]?.min ?? 255) < 80 && (credit.channels[0]?.max ?? 0) > 200)
  })

  it('雨雲のtileが欠けたら「雨なし」に見える画像を出さず、背景の欠けは許す', async () => {
    const clear = await solid(0, 0, 0, 0)
    const failing = (part: string) => async (url: string) =>
      url.includes(part) ? Promise.reject(new Error('timeout')) : clear
    const broken = setup({ documents, tile: failing('hrpns') })
    await assert.rejects(broken.weather.renderRadar('東京都千代田区'), /地図tileを取得できません/)
    assert.equal(broken.uploads.length, 0)

    const partial = setup({ documents, tile: failing('pale') })
    await partial.weather.renderRadar('東京都千代田区')
    assert.equal(partial.uploads.length, 1)
  })

  it('地点を中心に置き、拡大したtileも同じ位置に重ねる', async () => {
    const white = await solid(255, 255, 255, 1)
    const blue = await solid(0, 0, 255, 1)
    const clear = await solid(0, 0, 0, 0)
    const { weather, requests, uploads } = setup({
      documents,
      tile: async (url) =>
        url.includes('/hrpns/8/227/100') ? blue : url.includes('pale') ? white : clear,
    })
    await weather.renderRadar('東京都千代田区')
    // 千代田区（東経139.75度、北緯35.69度）はzoom 9で横454.8、縦201.6番目
    const base = requests.flatMap((url) => /pale\/(9\/.+)\.png/.exec(url)?.[1] ?? []).sort()
    const expected = [452, 453, 454, 455, 456].flatMap((x) =>
      [199, 200, 201, 202, 203].map((y) => `9/${x}/${y}`)
    )
    assert.deepEqual(base, expected)

    const { data, info } = await sharp(uploads[0]).raw().toBuffer({ resolveWithObject: true })
    const red = (x: number, y: number) => data[(y * info.width + x) * info.channels] ?? -1
    // zoom 8の227/100はzoom 9の454〜455列、200〜201行にあたる
    assert.ok(red(512, 512) < 130)
    assert.ok(red(280, 512) > 235 && red(860, 512) > 235)
    assert.ok(red(512, 70) > 235 && red(512, 650) > 235)
  })

  it('tileの取得は1回だけやり直し、4xxと画像でない応答は失敗にする', async () => {
    const clear = await solid(0, 0, 0, 0)
    const response = { failures: 1, error: new Error('timeout') as Error, body: clear }
    let tries = 0
    const { weather, uploads } = setup({
      documents,
      tile: async (url) => {
        if (!url.includes('/hrpns/8/227/100')) return clear
        tries += 1
        return tries <= response.failures ? Promise.reject(response.error) : response.body
      },
    })
    response.body = Buffer.from('<html>maintenance</html>')
    await assert.rejects(weather.renderRadar('東京都千代田区'), /地図tileを取得できません/)
    assert.equal(tries, 2)
    response.failures = 3
    response.error = Object.assign(new Error('404'), {
      isAxiosError: true,
      response: { status: 404 },
    })
    await assert.rejects(weather.renderRadar('東京都千代田区'), /地図tileを取得できません/)
    assert.equal(tries, 3)
    response.failures = 4
    response.error = new Error('timeout')
    response.body = clear
    await weather.renderRadar('東京都千代田区')
    assert.equal(tries, 5)
    assert.equal(uploads.length, 1)
  })

  it('ひまわり画像は観測時刻ごとに1枚だけ作る', async () => {
    const tile = await solid(9, 9, 9, 1)
    const { weather, uploads } = setup({
      documents: {
        'himawari/data/satimg/targetTimes_fd.json': [
          { basetime: '20261226032000', validtime: '20261226032000' },
          { basetime: '20261226033000', validtime: '20261226033000' },
        ],
      },
      tile: async () => tile,
    })
    const target = await weather.getLatestHimawariTarget()
    assert.equal(target.observedAt.toISOString(), '2026-12-26T03:30:00.000Z')
    await Promise.all([weather.renderHimawari(target), weather.renderHimawari(target)])
    assert.equal(uploads.length, 1)
    // ひまわりの出典は1行。雨雲の出典（2行）なら上の段まで明るい
    const { data, info } = await sharp(uploads[0]).raw().toBuffer({ resolveWithObject: true })
    const light = (x: number, y: number) => data[(y * info.width + x) * info.channels] ?? -1
    assert.ok(light(1020, 1020) > 180)
    assert.ok(light(1020, 975) < 40)
  })

  it('地図画像は1分に10枚まで、同時に2枚まで作る。作ってある画像はいつでも返す', async () => {
    const image = await solid(9, 9, 9, 1)
    const making = new Map<string, number>()
    let peak = 0
    const { weather, state, uploads } = setup({
      documents,
      tile: async (url) => {
        const time = /fd\/(\d+)\//.exec(url)?.[1]
        if (time === undefined) return image
        making.set(time, (making.get(time) ?? 0) + 1)
        peak = Math.max(peak, making.size)
        await new Promise((resolve) => setImmediate(resolve))
        const rest = (making.get(time) ?? 0) - 1
        if (rest === 0) making.delete(time)
        else making.set(time, rest)
        return image
      },
    })
    const render = (time: number) =>
      weather.renderHimawari({
        baseTime: String(time),
        validTime: String(time),
        observedAt: new Date(0),
      })
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, time) => render(time)))
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 10)
    assert.equal(uploads.length, 10)
    assert.ok(peak <= 2, `${peak}`)

    await assert.rejects(render(20), ServiceBusyError)
    await render(0)
    assert.equal(uploads.length, 10)
    state.now += 60_000
    await render(20)
    assert.equal(uploads.length, 11)
  })
})
