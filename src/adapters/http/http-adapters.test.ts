import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AxiosInstance } from 'axios'

import { MempoolBlockHeightProvider } from '@/adapters/http/block-height.js'
import { CoinGeckoCurrencyRateProvider } from '@/adapters/http/currency-rates.js'
import { HttpHealthcheck } from '@/adapters/http/healthcheck.js'
import { ImageHost } from '@/adapters/http/image-host.js'
import { JmaWeatherProvider } from '@/adapters/http/jma-weather.js'
import { GsiLocationProvider } from '@/adapters/http/location.js'

describe('HTTP adapters', () => {
  it('block heightを検証する', async () => {
    const provider = new MempoolBlockHeightProvider(
      fakeHttp({ get: async () => ({ data: '840000' }) })
    )
    assert.equal(await provider.getBlockHeight(), 840_000)

    const invalid = new MempoolBlockHeightProvider(
      fakeHttp({ get: async () => ({ data: 'invalid' }) })
    )
    await assert.rejects(invalid.getBlockHeight(), /不正/)
  })

  it('currency responseを共通rateへ変換する', async () => {
    let call = 0
    const provider = new CoinGeckoCurrencyRateProvider(
      fakeHttp({
        get: async () => {
          call += 1
          return call === 1
            ? { data: { rates: { usd: { value: 10 }, jpy: { value: 1_500 } } } }
            : { data: { usd: { jpy: 150 } } }
        },
      })
    )

    assert.deepEqual(await provider.getRates(), {
      btc2usd: 10,
      btc2jpy: 1_500,
      usd2jpy: 150,
    })

    const invalid = new CoinGeckoCurrencyRateProvider(fakeHttp({ get: async () => ({ data: {} }) }))
    await assert.rejects(invalid.getRates(), /currency API response/)
  })

  it('locationのempty responseと不正responseを区別する', async () => {
    const empty = new GsiLocationProvider(fakeHttp({ get: async () => ({ data: [] }) }))
    assert.equal(await empty.find('unknown'), null)

    const invalid = new GsiLocationProvider(fakeHttp({ get: async () => ({ data: [{}] }) }))
    await assert.rejects(invalid.find('invalid'), /形式/)
  })

  it('location responseをDTOへ変換する', async () => {
    const provider = new GsiLocationProvider(
      fakeHttp({
        get: async () => ({
          data: [
            {
              properties: { title: '東京都千代田区' },
              geometry: { coordinates: [139.75, 35.68] },
            },
          ],
        }),
      })
    )

    assert.deepEqual(await provider.find('東京'), {
      title: '東京都千代田区',
      coordinates: [139.75, 35.68],
    })
  })

  it('image host responseからURLを取得する', async () => {
    const host = new ImageHost(
      fakeHttp({
        post: async () => ({ data: { image: { url: 'https://images.example/image.webp' } } }),
      }),
      {
        baseUrl: 'https://images.example',
        apiKey: 'key',
        albumId: 'album',
      }
    )

    assert.equal(
      await host.upload('image', Buffer.from('image')),
      'https://images.example/image.webp'
    )

    const invalid = new ImageHost(fakeHttp({ post: async () => ({ data: {} }) }), {
      baseUrl: 'https://images.example',
      apiKey: 'key',
      albumId: 'album',
    })
    await assert.rejects(invalid.upload('image', Buffer.from('image')), /URL/)
  })

  it('healthcheckのresponseとerrorを伝える', async () => {
    const healthcheck = new HttpHealthcheck(
      fakeHttp({ get: async () => ({ data: { ok: true } }) }),
      'https://health.example'
    )
    assert.deepEqual(await healthcheck.ping(), { ok: true })

    const failed = new HttpHealthcheck(
      fakeHttp({
        get: async () => {
          throw new Error('unavailable')
        },
      }),
      'https://health.example'
    )
    await assert.rejects(failed.ping(), /unavailable/)
  })

  it('HTTP timeout/errorをcallerへ伝える', async () => {
    const provider = new GsiLocationProvider(
      fakeHttp({
        get: async () => {
          throw new Error('timeout')
        },
      })
    )
    await assert.rejects(provider.find('東京'), /timeout/)
  })

  it('JMA forecastをtyped reportへ変換する', async () => {
    const locations = {
      find: async () => ({
        title: '東京都千代田区',
        coordinates: [139.75, 35.68] as const,
      }),
    }
    const responses = new Map<string, unknown>([
      [
        'LonLatToAddress',
        {
          results: { muniCd: '13101' },
        },
      ],
      [
        'area.json',
        {
          class20s: { '1310100': { parent: '13001' } },
          class15s: { '13001': { parent: '130010' } },
          class10s: { '130010': { parent: '130000' } },
        },
      ],
      ['forecast/130000.json', forecastFixture()],
      ['overview_forecast/130000.json', { text: '概況です' }],
    ])
    const provider = new JmaWeatherProvider(
      fakeHttp({
        get: async (url: string) => {
          const entry = [...responses]
            .sort(([left], [right]) => right.length - left.length)
            .find(([suffix]) => url.includes(suffix))
          if (entry === undefined) throw new Error(`unexpected URL: ${url}`)
          return { data: entry[1] }
        },
      }),
      locations,
      new ImageHost(fakeHttp({}), { baseUrl: '', apiKey: '', albumId: '' }),
      {
        now: () => new Date('2026-07-25T00:00:00+09:00'),
        unixTime: () => 1,
      }
    )

    const report = await provider.getForecast('東京')
    assert.equal(report?.locationTitle, '東京都千代田区')
    assert.equal(report?.shortForecasts.length, 2)
    assert.equal(report?.longForecasts[0]?.weatherCode, 100)
    assert.equal(report?.overview, '概況です')
  })

  it('JMAのempty weather mapを拒否する', async () => {
    const provider = new JmaWeatherProvider(
      fakeHttp({ get: async () => ({ data: { near: { now: [] } } }) }),
      { find: async () => null },
      new ImageHost(fakeHttp({}), { baseUrl: '', apiKey: '', albumId: '' }),
      {
        now: () => new Date('2026-07-25T00:00:00+09:00'),
        unixTime: () => 1,
      }
    )

    await assert.rejects(provider.getWeatherMapUrl(), /見つかりません/)
  })
})

function fakeHttp(methods: {
  get?: (url: string, config?: unknown) => Promise<{ data: unknown }>
  post?: (url: string, data?: unknown, config?: unknown) => Promise<{ data: unknown }>
}): AxiosInstance {
  return {
    get: methods.get,
    post: methods.post,
  } as unknown as AxiosInstance
}

function forecastFixture(): unknown {
  return [
    {
      timeSeries: [
        {
          timeDefines: ['2026-07-25T00:00:00+09:00', '2026-07-26T00:00:00+09:00'],
          areas: [
            {
              area: { code: '130010' },
              weathers: ['晴', '曇'],
            },
          ],
        },
        {
          areas: [
            {
              pops: ['10', '20', '30', '40', '50', '60', '70', '80'],
            },
          ],
        },
        {
          areas: [{ temps: ['20', '30', '21', '31'] }],
        },
      ],
    },
    {
      timeSeries: [
        {
          timeDefines: [
            '2026-07-25T00:00:00+09:00',
            '2026-07-26T00:00:00+09:00',
            '2026-07-27T00:00:00+09:00',
          ],
          areas: [
            {
              reliabilities: ['', '', 'A'],
              pops: ['', '', '30'],
              weatherCodes: ['', '', '100'],
            },
          ],
        },
        {
          areas: [{ tempsMin: ['', '', '22'], tempsMax: ['', '', '32'] }],
        },
      ],
    },
  ]
}
