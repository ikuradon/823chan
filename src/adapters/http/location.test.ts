import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import type { AxiosInstance } from 'axios'

import { GsiLocationProvider } from '@/adapters/http/location.js'

/** 2026-12-26の実際の応答から、選び方に関わる行だけを元の順で残したもの。 */
const recorded = JSON.parse(
  readFileSync(new URL('../fixtures/gsi-address-search.json', import.meta.url), 'utf8')
) as Record<string, unknown>

function provider(responses = recorded) {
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

  it('市・区・町の順に選び、市の中の町名や別の接尾辞の地名は選ばない', async () => {
    const list = (...titles: string[]) =>
      titles.map((title, index) => ({
        geometry: { coordinates: [130 + index, 35] },
        properties: { title },
      }))
    const { locations } = provider({
      緑: list('北海道江別市緑町', '千葉県印旛郡緑町', '愛知県名古屋市緑', '神奈川県横浜市緑区'),
      朝日: list('北海道士別市朝日町', '山形県西村山郡朝日町'),
      美里町: list('北海道北見市美里町', '宮城県遠田郡美里町'),
    })
    assert.equal((await locations.find('緑'))?.title, '神奈川県横浜市緑区')
    assert.equal((await locations.find('朝日'))?.title, '山形県西村山郡朝日町')
    assert.equal((await locations.find('美里町'))?.title, '宮城県遠田郡美里町')
  })

  it('不正な応答を「見つからない」としてcacheしない', async () => {
    const responses: Record<string, unknown> = { 大阪: '<html>maintenance</html>' }
    const { locations } = provider(responses)
    await assert.rejects(locations.find('大阪'), /形式が不正/)
    responses.大阪 = recorded.大阪
    assert.equal((await locations.find('大阪'))?.title, '大阪府大阪市')
  })

  it('市を確かめる検索に失敗しても見つかっている区で答え、その答えは残さない', async () => {
    const responses: Record<string, unknown> = { ...recorded, 渋谷市: 'error', 佐渡市: 'error' }
    const { locations, queries } = provider(responses)
    assert.equal((await locations.find('渋谷'))?.title, '東京都渋谷区')
    await locations.find('渋谷')
    assert.equal(queries.filter((query) => query === '渋谷市').length, 2)
    // 先頭の結果しかなければ、別の場所を答えるより失敗にする
    await assert.rejects(locations.find('佐渡'), /形式が不正/)
  })

  it('検索では別の場所になる、よく知られた地名を選ぶ', async () => {
    const { locations, queries } = provider()
    assert.equal((await locations.find('銀座'))?.title, '東京都中央区銀座')
    assert.equal((await locations.find('伊達'))?.title, '福島県伊達市')
    assert.deepEqual(queries, [])
  })
})
