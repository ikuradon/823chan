import type { AxiosInstance } from 'axios'

import { TimedCache } from '@/adapters/http/timed-cache.js'
import { WELL_KNOWN_PLACES } from '@/data/well-known-places.js'
import type { LocationProvider, LocationResult } from '@/ports/external-services.js'

interface Candidate extends LocationResult {
  /** 施設や自然地名ではなく、都道府県から始まる住所。 */
  isAddress: boolean
}

const DAY = 24 * 60 * 60_000
const PREFECTURES = (
  '北海道 青森県 岩手県 宮城県 秋田県 山形県 福島県 茨城県 栃木県 群馬県 埼玉県 千葉県 東京都 神奈川県 ' +
  '新潟県 富山県 石川県 福井県 山梨県 長野県 岐阜県 静岡県 愛知県 三重県 滋賀県 京都府 大阪府 兵庫県 ' +
  '奈良県 和歌山県 鳥取県 島根県 岡山県 広島県 山口県 徳島県 香川県 愛媛県 高知県 福岡県 佐賀県 長崎県 ' +
  '熊本県 大分県 宮崎県 鹿児島県 沖縄県'
).split(' ')

/**
 * 国土地理院の住所検索。結果は関連度順ではなく（住所は都道府県code順）、
 * 先頭を使うと「大阪」が福島県二本松市になるので、名前の合う自治体を先に選ぶ。
 */
export class GsiLocationProvider implements LocationProvider {
  private readonly places: TimedCache<LocationResult | null>

  constructor(
    private readonly http: AxiosInstance,
    now?: () => number
  ) {
    this.places = new TimedCache(500, now)
  }

  async find(query: string): Promise<LocationResult | null> {
    const name = query.trim()
    if (name.length === 0) return null
    const known = WELL_KNOWN_PLACES.get(name)
    if (known !== undefined) {
      const [title, longitude, latitude] = known
      return { title, coordinates: [longitude, latitude] }
    }
    return this.places.get(name, DAY, async () => {
      const chosen = await this.choose(name)
      return chosen && { title: chosen.title, coordinates: chosen.coordinates }
    })
  }

  /** 「福島」は福島市、検索結果に同名の市がない「東京」「佐賀」は都県、「渋谷」「軽井沢」は区・町にする。 */
  private async choose(name: string): Promise<Candidate | null> {
    const candidates = await this.search(name)
    const listed =
      candidates.find(({ title, isAddress }) => isAddress && title === name) ??
      findMunicipality(candidates, `${name}市`) ??
      (/[市区町村]$/.test(name) ? findMunicipality(candidates, name) : undefined)
    if (listed !== undefined) return listed

    const prefecture = PREFECTURES.find((title) => title.slice(0, -1) === name)
    if (prefecture !== undefined) {
      const found = (await this.search(prefecture)).find(({ title }) => title === prefecture)
      if (found !== undefined) return found
    }

    const local =
      findMunicipality(candidates, `${name}区`) ??
      findMunicipality(candidates, `${name}町`) ??
      findMunicipality(candidates, `${name}村`)
    // 「佐渡」の検索結果には佐渡市が入らない
    const cities = await this.search(`${name}市`).catch((error: unknown) => {
      if (local === undefined) throw error
      // 区町村が見つかっていればそれで答えるが、市を確かめられていないので残さない
      this.places.delete(name)
      return []
    })

    const first = candidates[0]
    return (
      findMunicipality(cities, `${name}市`) ??
      local ??
      // 「東京駅」の先頭は「北海道札幌市東区」のように、名前を含まないことがある
      (first?.title.includes(name) === false
        ? candidates.find(({ title }) => title === name)
        : undefined) ??
      first ??
      null
    )
  }

  private async search(query: string): Promise<Candidate[]> {
    const response = await this.http.get<unknown>(
      'https://msearch.gsi.go.jp/address-search/AddressSearch',
      { params: { q: query } }
    )
    if (!Array.isArray(response.data)) {
      throw new Error('location API responseの形式が不正です')
    }
    return response.data.map(parseCandidate)
  }
}

/** 住所のうち、都道府県（区は政令市、町村は郡）のすぐ下が `name` のもの。「江別市栄町」は町ではない。 */
function findMunicipality(candidates: readonly Candidate[], name: string): Candidate | undefined {
  const parent = name.endsWith('区') ? /^(?:.+市)?$/ : /^(?:.+郡)?$/
  return candidates.find(({ title, isAddress }) => {
    const prefecture = PREFECTURES.find((prefix) => title.startsWith(prefix))
    if (!isAddress || prefecture === undefined || !title.endsWith(name)) return false
    return parent.test(title.slice(prefecture.length, -name.length))
  })
}

function parseCandidate(value: unknown): Candidate {
  if (!isRecord(value) || !isRecord(value.properties) || !isRecord(value.geometry)) {
    throw new Error('location API responseの形式が不正です')
  }

  const coordinates = value.geometry.coordinates
  if (
    typeof value.properties.title !== 'string' ||
    !Array.isArray(coordinates) ||
    coordinates.length < 2 ||
    typeof coordinates[0] !== 'number' ||
    typeof coordinates[1] !== 'number'
  ) {
    throw new Error('location API responseのfieldが不正です')
  }

  return {
    title: value.properties.title,
    coordinates: [coordinates[0], coordinates[1]],
    isAddress: value.properties.dataSource === undefined,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
