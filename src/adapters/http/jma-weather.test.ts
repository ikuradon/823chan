import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { AxiosInstance } from 'axios'
import sharp from 'sharp'

import type { ImageHost } from '@/adapters/http/image-host.js'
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
const BOSAI = 'https://www.jma.go.jp/bosai/'
const tokyo = fixture.places['東京都千代田区'] ?? assert.fail()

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
  const broken = new Set<string>()
  const all: Record<string, unknown> = { ...fixture.documents, ...documents }
  const http = {
    get: async (url: string, options?: { params?: { lon: number } }) => {
      requests.push(url)
      if (url.includes('LonLatToAddress')) {
        const place = Object.values(fixture.places).find(
          ({ coordinates }) => coordinates[0] === options?.params?.lon
        )
        return { data: reverse ?? place?.reverse }
      }
      if (/\.(?:png|jpg)$/.test(url) && tile !== undefined) return { data: await tile(url) }
      if (broken.has(url.replace(BOSAI, ''))) return { data: '<html>maintenance</html>' }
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
    { find: async (name) => fixture.places[name] ?? null },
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
    assert.equal(await morning.answer('東京都千代田区'), fixture.tokyoAnswers['05'])
    const evening = setup({ documents: { [file]: fixture.tokyo17 } })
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
      const text = await answer('宮城県仙台市')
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

  it('200で返ったHTMLをcacheしない', async () => {
    const { answer, broken } = setup()
    broken.add('common/const/area.json')
    await assert.rejects(answer('東京都千代田区'), /JSONではない応答/)
    broken.clear()
    assert.equal(await answer('東京都千代田区'), fixture.answers['東京都千代田区'])
  })

  it('概況や週間予報がなくても、ある分を返す', async () => {
    const file = 'forecast/data/forecast/130000.json'
    const [short] = fixture.documents[file] as unknown[]
    const { answer, errors } = setup({
      documents: {
        [file]: [short, { timeSeries: [] }],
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

    // 隙間なく全面に重なっている
    const { width, height, channels } = await sharp(uploads[0]).metadata()
    assert.deepEqual([width, height], [1024, 1024])
    const { channels: stats } = await sharp(uploads[0]).stats()
    assert.ok((stats[0]?.max ?? 255) < 10 && (stats[2]?.min ?? 0) > 245, `channels ${channels}`)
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
    assert.ok(red(512, 512) < 20)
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
  })
})
