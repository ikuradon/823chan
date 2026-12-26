import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { AxiosInstance } from 'axios'

import { GsiLocationProvider } from '@/adapters/http/location.js'

/** 2026-12-26の実際の応答から、選び方に関わる行だけを元の順で残したもの。 */
const responses = JSON.parse(
  readFileSync(new URL('../fixtures/gsi-address-search.json', import.meta.url), 'utf8')
) as Record<string, unknown>

function provider() {
  const queries: string[] = []
  const http = {
    get: async (_url: string, options: { params: { q: string } }) => {
      queries.push(options.params.q)
      return { data: responses[options.params.q] ?? [] }
    },
  } as unknown as AxiosInstance
  return { locations: new GsiLocationProvider(http), queries }
}

describe('GsiLocationProvider', () => {
  it('先頭の結果ではなく、名前の合う自治体を選ぶ', async () => {
    const { locations } = provider()
    const expected = {
      東京: '東京都',
      東京都: '東京都',
      大阪: '大阪府大阪市',
      福島: '福島県福島市',
      石川: '石川県',
      川崎: '神奈川県川崎市',
      渋谷: '東京都渋谷区',
      軽井沢: '長野県北佐久郡軽井沢町',
      府中市: '東京都府中市',
      佐渡: '新潟県佐渡市',
      東京駅: '東京駅',
    }
    for (const [name, title] of Object.entries(expected)) {
      assert.equal((await locations.find(name))?.title, title, name)
    }
    assert.equal(await locations.find('どこにもない'), null)
  })

  it('同じ地名を何度も検索しない', async () => {
    const { locations, queries } = provider()
    const [first, second] = await Promise.all([locations.find('大阪'), locations.find(' 大阪 ')])
    assert.deepEqual(first, { title: '大阪府大阪市', coordinates: first?.coordinates })
    assert.equal(second, first)
    assert.deepEqual(queries, ['大阪'])
  })
})
