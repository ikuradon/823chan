import { parse } from 'date-fns'
import type { AxiosInstance } from 'axios'

import type { ImageHost } from '@/adapters/http/image-host.js'
import { TileMap } from '@/adapters/http/tile-map.js'
import { TimedCache } from '@/adapters/http/timed-cache.js'
import type { Clock } from '@/core/clock.js'
import type {
  ForecastReport,
  HimawariImage,
  HimawariTarget,
  LocationProvider,
  LongForecast,
  RadarImage,
  ShortForecast,
  WeatherProvider,
} from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'

// dataの形式、発表時刻、区域の対応は docs/jma-data.md にまとめてある
const JMA = 'https://www.jma.go.jp/bosai'
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** 5・11・17時のほか随時に訂正が出るので、発表時刻まで待たずに短い期限で取り直す。 */
const FORECAST_LIFETIME = 5 * MINUTE
/** 雨雲は5分、ひまわりは10分ごとに増える。 */
const TARGET_TIME_LIFETIME = MINUTE
/** 区域の表は年に数回しか変わらない。 */
const AREA_LIFETIME = DAY
const IMAGE_LIFETIME = 10 * MINUTE

/** 府県予報区のうち、予報と概況が隣の予報区のfileに入っているもの。 */
const FORECAST_FILES: Readonly<Record<string, string>> = { '014030': '014100', '460040': '460100' }

/** timeSeriesの1要素。areaは並び順ではなくcodeで引く。 */
interface Series {
  times: string[]
  areas: ReadonlyMap<string, Record<string, unknown>>
}

export class JmaWeatherProvider implements WeatherProvider {
  private readonly documents: TimedCache<unknown>
  private readonly imageUrls: TimedCache<string>
  private readonly tileMap: TileMap

  constructor(
    private readonly http: AxiosInstance,
    private readonly locations: LocationProvider,
    private readonly imageHost: ImageHost,
    private readonly clock: Clock,
    private readonly logger: Logger
  ) {
    const now = () => clock.now().getTime()
    this.documents = new TimedCache(100, now)
    this.imageUrls = new TimedCache(100, now)
    this.tileMap = new TileMap(http, now)
  }

  async getForecast(location: string): Promise<ForecastReport | null> {
    const place = await this.locations.find(location)
    if (place === null) {
      return null
    }
    const [areas, municipality, pointTable, weekAreaTable, weekPointTable] = await Promise.all([
      this.getJson(`${JMA}/common/const/area.json`, AREA_LIFETIME),
      this.getMunicipalityCode(place.coordinates),
      this.getJson(`${JMA}/forecast/const/forecast_area.json`, AREA_LIFETIME),
      this.getJson(`${JMA}/forecast/const/week_area05.json`, AREA_LIFETIME),
      this.getJson(`${JMA}/forecast/const/week_area.json`, AREA_LIFETIME),
    ])
    if (municipality === null) {
      return null
    }
    const area = resolveForecastArea(areas, municipality, place.title)
    if (area === null) {
      return null
    }

    const file = FORECAST_FILES[area.office] ?? area.office
    const [forecast, overview] = await Promise.all([
      this.getJson(`${JMA}/forecast/data/forecast/${file}.json`, FORECAST_LIFETIME),
      this.getOverview(file),
    ])
    if (!Array.isArray(forecast)) {
      throw new Error('forecast API responseの形式が不正です')
    }

    const point = tableRows(pointTable).find((row) => row.class10 === area.class10)
    const weekAreas = stringArray(expectRecord(weekAreaTable, 'week area table')[area.class10])
    return {
      locationTitle: place.title,
      shortForecasts: buildShortForecasts(
        forecast[0],
        area.class10,
        stringArray(point?.amedas)[0] ?? ''
      ),
      longForecasts: buildLongForecasts(forecast[1], weekAreas, tableRows(weekPointTable)),
      overview,
    }
  }

  async getWeatherMapUrl(): Promise<string> {
    const list = await this.getJson(`${JMA}/weather_map/data/list.json`, FORECAST_LIFETIME)
    const near = expectRecord(expectRecord(list, 'weather map response').near, 'weather map near')
    const latest = stringArray(near.now).at(-1)
    if (latest === undefined) {
      throw new Error('weather mapが見つかりません')
    }
    return `${JMA}/weather_map/data/png/${latest}`
  }

  async getLatestHimawariTarget(): Promise<HimawariTarget> {
    const times = await this.getJson(
      `${JMA}/himawari/data/satimg/targetTimes_fd.json`,
      TARGET_TIME_LIFETIME
    )
    // 古い順に並んでいる
    const target = parseTargetTime(Array.isArray(times) ? times.at(-1) : undefined)
    const observedAt = parse(`${target.baseTime}Z`, 'yyyyMMddHHmmssX', this.clock.now())
    if (Number.isNaN(observedAt.getTime())) {
      throw new Error('himawariの観測時刻が不正です')
    }
    return { ...target, observedAt }
  }

  async renderHimawari(target: HimawariTarget): Promise<HimawariImage> {
    const title = `himawari-${target.baseTime}`
    const url = await this.imageUrls.get(title, IMAGE_LIFETIME, async () => {
      const image = await this.tileMap.render([137, 34.5], 5, [
        {
          url: `${JMA}/himawari/data/satimg/${target.baseTime}/fd/${target.validTime}/B13/TBB/{z}/{x}/{y}.jpg`,
          required: true,
        },
        { url: 'https://www.jma.go.jp/tile/jma/sat/{z}/{x}/{y}.png' },
      ])
      return this.imageHost.upload(title, image)
    })
    return { target, url }
  }

  async renderRadar(location: string): Promise<RadarImage | null> {
    const [place, times] = await Promise.all([
      this.locations.find(location),
      this.getJson(`${JMA}/jmatile/data/nowc/targetTimes_N1.json`, TARGET_TIME_LIFETIME),
    ])
    if (place === null) {
      return null
    }

    // 新しい順に並んでいる
    const target = parseTargetTime(Array.isArray(times) ? times[0] : undefined)
    const key = `radar-${target.baseTime}-${place.coordinates.join()}`
    const url = await this.imageUrls.get(key, IMAGE_LIFETIME, async () => {
      const image = await this.tileMap.render(place.coordinates, 9, [
        { url: 'https://www.jma.go.jp/tile/gsi/pale/{z}/{x}/{y}.png' },
        {
          url: `${JMA}/jmatile/data/nowc/${target.baseTime}/none/${target.validTime}/surf/hrpns/{z}/{x}/{y}.png`,
          // 雨雲があるのは偶数のzoomだけで、奇数では雨が降っていても透明なtileが返る
          zoom: 8,
          required: true,
        },
        { url: `${JMA}/jmatile/data/map/none/none/none/surf/mask/{z}/{x}/{y}.png` },
      ])
      return this.imageHost.upload(`radar-${this.clock.unixTime()}`, image)
    })
    return { locationTitle: place.title, url }
  }

  private getJson(url: string, lifetime: number): Promise<unknown> {
    return this.documents.get(url, lifetime, async () => (await this.http.get<unknown>(url)).data)
  }

  /** 全国地方公共団体code（5桁、政令市は区まで）。海上など市区町村のない所ではnull。 */
  private async getMunicipalityCode([lon, lat]: readonly [number, number]): Promise<string | null> {
    const data = await this.documents.get(`municipality ${lon},${lat}`, AREA_LIFETIME, async () => {
      const response = await this.http.get<unknown>(
        'https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress',
        { params: { lon, lat } }
      )
      return response.data
    })
    const { results } = expectRecord(data, 'reverse geocoder response')
    return isRecord(results) && typeof results.muniCd === 'string'
      ? results.muniCd.padStart(5, '0')
      : null
  }

  /** 概況がなくても予報は返す。 */
  private async getOverview(file: string): Promise<string | null> {
    try {
      const overview = await this.getJson(
        `${JMA}/forecast/data/overview_forecast/${file}.json`,
        FORECAST_LIFETIME
      )
      return stringOf(expectRecord(overview, 'forecast overview').text) ?? null
    } catch (error) {
      this.logger.error('天気概況の取得に失敗しました', error)
      return null
    }
  }
}

/** 市区町村の一次細分区域（class10）と府県予報区（office）をarea.jsonから求める。 */
function resolveForecastArea(
  areaTable: unknown,
  municipality: string,
  title: string
): { class10: string; office: string } | null {
  const root = expectRecord(areaTable, 'area response')
  const class20s = expectRecord(root.class20s, 'class20s')
  const codes = Object.keys(class20s).sort()

  let parts = codes.filter((code) => code.startsWith(municipality))
  if (parts.length === 0 && municipality[2] === '1') {
    // 政令市の区は載っていない。区codeの直前にある市codeを使う（14104 中区 → 14100 横浜市）
    const city = codes.findLast(
      (code) => code.startsWith(municipality.slice(0, 3)) && code < municipality
    )
    parts = codes.filter((code) => city !== undefined && code.startsWith(city.slice(0, 5)))
  }
  // 分割された市町村（北見市北見／北見市常呂）は、地名に含まれる部分か、中心部である最初の部分
  const code =
    parts.slice(1).find((part) => {
      const name = stringOf(expectRecord(class20s[part], part).name)?.replace(/^.+?[市町村]/, '')
      return name !== undefined && name.length > 0 && title.includes(name)
    }) ?? parts[0]
  if (code === undefined) {
    return null
  }

  const class15 = parentOf(class20s, code)
  const class10 = parentOf(root.class15s, class15)
  return { class10, office: parentOf(root.class10s, class10) }
}

/** 今日と明日の予報。気温は区域の代表地点（amedas）の値。 */
function buildShortForecasts(report: unknown, class10: string, point: string): ShortForecast[] {
  const weather = findSeries(report, 'weathers')
  const precipitation = findSeries(report, 'pops')
  const temperature = findSeries(report, 'temps')
  if (weather?.areas.has(class10) !== true) {
    throw new Error(`forecast responseに対象地域 ${class10} がありません`)
  }

  return weather.times.slice(0, 2).map((time, index) => {
    const day = time.slice(0, 10)
    return {
      date: parseDate(time),
      // 0時が朝の最低、9時が日中の最高。当日の0時には最低気温ではない値が入っている
      minimumTemperature:
        (index > 0 ? valueAt(temperature, point, 'temps', `${day}T00`) : undefined) ?? '--',
      maximumTemperature: valueAt(temperature, point, 'temps', `${day}T09`) ?? '--',
      weather: valueAt(weather, class10, 'weathers', time) ?? '--',
      precipitationProbabilities: ['00', '06', '12', '18'].map((hour) => {
        const value = valueAt(precipitation, class10, 'pops', `${day}T${hour}`)
        return value === undefined ? '----' : `${value.padStart(3, ' ')}%`
      }),
    }
  })
}

/** 信頼度の付く3日目以降の予報。週間予報の区域は季節によって一次細分区域より広くなる。 */
function buildLongForecasts(
  report: unknown,
  weekAreas: readonly string[],
  weekPoints: readonly Record<string, unknown>[]
): LongForecast[] {
  const weather = findSeries(report, 'reliabilities')
  const temperature = findSeries(report, 'tempsMin')
  const area = weekAreas.find((code) => weather?.areas.has(code))
  if (weather === undefined || area === undefined) {
    return []
  }

  const point = stringOf(weekPoints.find((row) => row.week === area)?.amedas) ?? ''
  return weather.times.slice(2).map((time) => ({
    date: parseDate(time),
    reliability: valueAt(weather, area, 'reliabilities', time) ?? '-',
    minimumTemperature: valueAt(temperature, point, 'tempsMin', time) ?? '--',
    maximumTemperature: valueAt(temperature, point, 'tempsMax', time) ?? '--',
    precipitationProbability: valueAt(weather, area, 'pops', time) ?? '--',
    weatherCode: Number(valueAt(weather, area, 'weatherCodes', time)),
  }))
}

/** `key` の値を持つtimeSeriesを探す。 */
function findSeries(report: unknown, key: string): Series | undefined {
  const { timeSeries } = expectRecord(report, 'forecast document')
  if (!Array.isArray(timeSeries)) {
    throw new Error('forecast documentにtimeSeriesがありません')
  }
  for (const value of timeSeries) {
    const series = expectRecord(value, 'forecast timeSeries')
    const areas = recordArray(series.areas).filter((area) => key in area)
    if (areas.length > 0) {
      return {
        times: stringArray(series.timeDefines),
        areas: new Map(
          areas.map((area) => [stringOf(expectRecord(area.area, 'forecast area').code) ?? '', area])
        ),
      }
    }
  }
  return undefined
}

/** 時刻が `time` で始まる値。areaや時刻がない、または空ならundefined。 */
function valueAt(
  series: Series | undefined,
  area: string,
  key: string,
  time: string
): string | undefined {
  const values = series?.areas.get(area)?.[key]
  const index = series?.times.findIndex((candidate) => candidate.startsWith(time)) ?? -1
  return Array.isArray(values) && index >= 0 ? stringOf(values[index]) : undefined
}

function parseTargetTime(value: unknown): { baseTime: string; validTime: string } {
  const target = expectRecord(value, 'target time')
  if (typeof target.basetime !== 'string' || typeof target.validtime !== 'string') {
    throw new Error('target timeの形式が不正です')
  }
  return { baseTime: target.basetime, validTime: target.validtime }
}

function parseDate(value: string): Date {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error('forecast dateが不正です')
  }
  return date
}

function parentOf(table: unknown, code: string): string {
  const parent = stringOf(expectRecord(expectRecord(table, 'area table')[code], code).parent)
  if (parent === undefined) {
    throw new Error(`area ${code}にparentがありません`)
  }
  return parent
}

/** 府県予報区ごとの配列を1つにまとめる。 */
function tableRows(value: unknown): Record<string, unknown>[] {
  return Object.values(expectRecord(value, 'forecast area table')).flatMap(recordArray)
}

function recordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function expectRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${name}の形式が不正です`)
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
