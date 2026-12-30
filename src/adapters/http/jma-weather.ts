import { format, isSameDay, parse } from 'date-fns'
import type { AxiosInstance } from 'axios'

import type { ImageHost } from '@/adapters/http/image-host.js'
import { TileMap } from '@/adapters/http/tile-map.js'
import { TimedCache } from '@/adapters/http/timed-cache.js'
import { TaskQueue } from '@/adapters/task-queue.js'
import type { Clock } from '@/core/clock.js'
import { FORECAST_POINTS } from '@/data/forecast-points.js'
import { HIMAWARI_CREDIT, RADAR_CREDIT } from '@/data/map-credits.js'
import { ServiceBusyError } from '@/ports/external-services.js'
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

/** 地図画像はtileを集めてuploadするので、作る数を全体で抑える。作ってある画像は数えない。 */
const MAX_CONCURRENT_RENDERS = 2
const MAX_WAITING_RENDERS = 10
const MAX_RENDERS_PER_MINUTE = 10

/** 府県予報区のうち、予報と概況が隣の予報区のfileに入っているもの。 */
const FORECAST_FILES: Readonly<Record<string, string>> = { '014030': '014100', '460040': '460100' }

/**
 * 分割された市町村のうち、中心部と一次細分区域（class10）の違う部分のclass20と、そこに入る町名。
 * keyは逆geocoderの市区町村code。境界の出典は docs/jma-data.md。
 */
const SPLIT_PARTS: Readonly<Record<string, readonly [class20: string, towns: string]>> = {
  '01208': ['0120802', '常呂'],
  '01346': ['0134602', '熊石'],
  '04101': [
    '0410002',
    '赤坂|愛子|芋沢|大倉|落合|上愛子|国見.丘|熊.根|栗生|郷六|作並|下愛子|高野原|中山台|中山吉成|錦.丘|ニッカ|新川|南吉成|みやぎ台|向田|吉成|臨済院',
  ],
  '04104': ['0410002', '秋保'],
  '04105': ['0410002', ''],
  '04213': ['0421302', '一迫|鶯沢|栗駒|花山'],
  '04215': ['0421502', '岩出山|鳴子'],
  '04421': ['0442102', '小野|学苑|宮床|もみじ.丘|吉岡|吉田'],
  '07203': ['0720302', '湖南町'],
  '07344': ['0734402', '田良尾|羽鳥|湯本'],
  '20215': ['2021502', '奈良井|贄川|木曽平沢'],
  '23211': ['2321102', '足助|稲武|旭|下山'],
  '25201': [
    '2520102',
    '伊香立|山百合の丘|葛川|北小松|南小松|北比良|南比良|大物|荒川|木戸|八屋戸|南船路|和邇|栗原|小野|水明|湖青|朝日[一二]丁目',
  ],
  '29207': ['2920702', '大塔町'],
  '42202': ['4220202', '宇久町'],
  '42212': ['4221202', '江島|平島'],
}

const PREFECTURE = /^(?:北海道|東京都|京都府|大阪府|.{2,3}県)$/
/** 地名を読めて、弱い雨も海や陸の色と見分けられる濃さ。 */
const RAIN_OPACITY = 0.6

interface AreaTables {
  class20s: Record<string, unknown>
  class15s: Record<string, unknown>
  class10s: Record<string, unknown>
  offices: Record<string, unknown>
}

/** timeSeriesの1要素。areaは並び順ではなくcodeで引く。 */
interface Series {
  times: string[]
  areas: ReadonlyMap<string, Record<string, unknown>>
  names: ReadonlyMap<string, string>
}

export class JmaWeatherProvider implements WeatherProvider {
  private readonly documents: TimedCache<unknown>
  private readonly municipalities: TimedCache<{ code: string; town: string | undefined } | null>
  private readonly imageUrls: TimedCache<string>
  private readonly tileMap: TileMap
  private readonly renderQueue = new TaskQueue({
    concurrency: MAX_CONCURRENT_RENDERS,
    maxWaiting: MAX_WAITING_RENDERS,
  })
  private renderedAt: number[] = []

  constructor(
    private readonly http: AxiosInstance,
    private readonly locations: LocationProvider,
    private readonly imageHost: ImageHost,
    private readonly clock: Clock,
    private readonly logger: Logger
  ) {
    const now = () => clock.now().getTime()
    this.documents = new TimedCache(100, now)
    this.municipalities = new TimedCache(500, now)
    this.imageUrls = new TimedCache(100, now)
    this.tileMap = new TileMap(http, now)
  }

  async getForecast(location: string): Promise<ForecastReport | null> {
    const place = await this.locations.find(location)
    if (place === null) {
      return null
    }
    const [areas, municipality, pointRows, weekAreas, weekPointRows] = await Promise.all([
      this.getJson(`${JMA}/common/const/area.json`, AREA_LIFETIME, parseAreaTables),
      this.getMunicipality(place.coordinates),
      this.getJson(`${JMA}/forecast/const/forecast_area.json`, AREA_LIFETIME, parseTableRows),
      this.getJson(`${JMA}/forecast/const/week_area05.json`, AREA_LIFETIME, parseWeekAreas),
      this.getJson(`${JMA}/forecast/const/week_area.json`, AREA_LIFETIME, parseTableRows),
    ])
    if (municipality === null) {
      return null
    }
    const area = resolveForecastArea(areas, municipality.code, municipality.town ?? place.title)
    if (area === null) {
      return null
    }

    const file = FORECAST_FILES[area.office] ?? area.office
    const [[short, weekly], overview] = await Promise.all([
      this.getJson(
        `${JMA}/forecast/data/forecast/${file}.json`,
        FORECAST_LIFETIME,
        parseForecastDocuments
      ),
      this.getOverview(file),
    ])

    const today = format(this.clock.now(), 'yyyy-MM-dd')
    const temperatures = findSeries(short, 'temps')
    const points = stringArray(pointRows.find((row) => row.class10 === area.class10)?.amedas)
    const point = nearestPoint(
      points.filter((code) => temperatures?.areas.has(code)),
      place.coordinates
    )
    const weekArea = weekAreas[area.class10]?.find((code) =>
      findSeries(weekly, 'reliabilities')?.areas.has(code)
    )
    const weekPoint = stringOf(weekPointRows.find((row) => row.week === weekArea)?.amedas)
    const longForecasts = buildLongForecasts(weekly, weekArea ?? '', weekPoint ?? '')
    const shortForecasts = buildShortForecasts(short, area.class10, point ?? '')
    const weekAreaName = fullAreaName(
      findSeries(weekly, 'reliabilities')?.names.get(weekArea ?? '') ?? '',
      nameOf(areas.offices, area.office),
      place.title
    )
    const weekPointName = findSeries(weekly, 'tempsMin')?.names.get(weekPoint ?? '') ?? ''
    // 府県天気予報の3日目は天気だけで、週間予報には気温と降水確率もある。
    // 区域が同じで天気も同じか週間予報の方が新しければ週間予報の行にし、
    // ほかは聞かれた場所の天気を残して、週間予報の値を区域と地点の名前つきで補う
    const shownShort = shortForecasts.flatMap(({ weatherCode, ...forecast }, index) => {
      const long = longForecasts.find(({ date }) => isSameDay(date, forecast.date))
      if (index < 2 || long === undefined) return [forecast]
      if (
        weekArea === area.class10 &&
        (long.weatherCode === weatherCode || issuedAt(weekly) > issuedAt(short))
      ) {
        return []
      }
      const { minimumTemperature, maximumTemperature, precipitationProbability } = long
      const values = [minimumTemperature, maximumTemperature, precipitationProbability]
      if (values.every((value) => value === '--')) return [forecast]
      return [
        {
          ...forecast,
          weekly: {
            area: weekAreaName,
            point: weekPointName,
            minimumTemperature,
            maximumTemperature,
            precipitationProbability,
          },
        },
      ]
    })

    // 地点が聞かれた市町村（都道府県を聞かれたらその中）にあれば、名前を示すまでもない
    const pointName = (series: Series | undefined, code: string | undefined) => {
      if (code === undefined || PREFECTURE.test(place.title)) return null
      const class20 =
        FORECAST_POINTS[code]?.class20 ??
        stringOf(pointRows.find((row) => stringArray(row.amedas)[0] === code)?.class20)
      return class20 !== undefined &&
        municipalityOf(areas, class20) === municipalityOf(areas, area.class20)
        ? null
        : (series?.names.get(code) ?? null)
    }
    return {
      locationTitle: forecastTitle(place.title, areas, area.class10),
      shortForecasts: shownShort.filter(({ date }) => dayOf(date) >= today),
      longForecasts: longForecasts.filter(
        ({ date }) =>
          dayOf(date) >= today && !shownShort.some((shown) => isSameDay(shown.date, date))
      ),
      shortForecastPoint: pointName(temperatures, point),
      longForecastPoint: pointName(findSeries(weekly, 'tempsMin'), weekPoint),
      longForecastArea: weekArea === area.class10 ? null : weekAreaName,
      overview,
    }
  }

  async getWeatherMapUrl(): Promise<string> {
    const latest = await this.getJson(
      `${JMA}/weather_map/data/list.json`,
      FORECAST_LIFETIME,
      (list) => {
        const near = expectRecord(
          expectRecord(list, 'weather map response').near,
          'weather map near'
        )
        const file = stringArray(near.now).at(-1)
        if (file === undefined) throw new Error('weather mapが見つかりません')
        return file
      }
    )
    return `${JMA}/weather_map/data/png/${latest}`
  }

  async getLatestHimawariTarget(): Promise<HimawariTarget> {
    // 古い順に並んでいる
    const target = await this.getJson(
      `${JMA}/himawari/data/satimg/targetTimes_fd.json`,
      TARGET_TIME_LIFETIME,
      (times) => parseTargetTime(Array.isArray(times) ? times.at(-1) : undefined)
    )
    const observedAt = parse(`${target.baseTime}Z`, 'yyyyMMddHHmmssX', this.clock.now())
    if (Number.isNaN(observedAt.getTime())) {
      throw new Error('himawariの観測時刻が不正です')
    }
    return { ...target, observedAt }
  }

  async renderHimawari(target: HimawariTarget): Promise<HimawariImage> {
    const title = `himawari-${target.baseTime}`
    const url = await this.getImageUrl(title, async () => {
      const image = await this.tileMap.render(
        [137, 34.5],
        5,
        [
          {
            url: `${JMA}/himawari/data/satimg/${target.baseTime}/fd/${target.validTime}/B13/TBB/{z}/{x}/{y}.jpg`,
            required: true,
          },
          { url: 'https://www.jma.go.jp/tile/jma/sat/{z}/{x}/{y}.png' },
        ],
        HIMAWARI_CREDIT
      )
      return this.imageHost.upload(title, image)
    })
    return { target, url }
  }

  async renderRadar(location: string): Promise<RadarImage | null> {
    // 新しい順に並んでいる
    const [place, target] = await Promise.all([
      this.locations.find(location),
      this.getJson(`${JMA}/jmatile/data/nowc/targetTimes_N1.json`, TARGET_TIME_LIFETIME, (times) =>
        parseTargetTime(Array.isArray(times) ? times[0] : undefined)
      ),
    ])
    if (place === null) {
      return null
    }

    const key = `radar-${target.baseTime}-${place.coordinates.join()}`
    const url = await this.getImageUrl(key, async () => {
      const image = await this.tileMap.render(
        place.coordinates,
        9,
        [
          { url: 'https://www.jma.go.jp/tile/gsi/pale/{z}/{x}/{y}.png' },
          {
            url: `${JMA}/jmatile/data/nowc/${target.baseTime}/none/${target.validTime}/surf/hrpns/{z}/{x}/{y}.png`,
            // 雨雲があるのは偶数のzoomだけで、奇数では雨が降っていても透明なtileが返る
            zoom: 8,
            required: true,
            opacity: RAIN_OPACITY,
          },
          { url: `${JMA}/jmatile/data/map/none/none/none/surf/mask/{z}/{x}/{y}.png` },
        ],
        RADAR_CREDIT
      )
      return this.imageHost.upload(`radar-${this.clock.unixTime()}`, image)
    })
    return { locationTitle: place.title, url }
  }

  private getImageUrl(key: string, render: () => Promise<string>): Promise<string> {
    return this.imageUrls.get(key, IMAGE_LIFETIME, async () => {
      const now = this.clock.now().getTime()
      this.renderedAt = this.renderedAt.filter((time) => time <= now && now - time < MINUTE)
      if (this.renderedAt.length >= MAX_RENDERS_PER_MINUTE) {
        throw new ServiceBusyError()
      }
      this.renderedAt.push(now)
      return this.renderQueue.run(render)
    })
  }

  /** 障害時のHTMLや空の応答をcacheしないよう、形の確認までを1回の取得とする。 */
  private getJson<T>(url: string, lifetime: number, parseData: (data: unknown) => T): Promise<T> {
    // 同じURLは常に同じparseDataで読む
    return this.documents.get(url, lifetime, async () =>
      parseData((await this.http.get<unknown>(url)).data)
    ) as Promise<T>
  }

  /** 全国地方公共団体code（5桁、政令市は区まで）と町名。海上など市区町村のない所ではnull。 */
  private async getMunicipality([lon, lat]: readonly [number, number]): Promise<{
    code: string
    town: string | undefined
  } | null> {
    return this.municipalities.get(`${lon},${lat}`, AREA_LIFETIME, async () => {
      const response = await this.http.get<unknown>(
        'https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress',
        { params: { lon, lat } }
      )
      const { results } = expectRecord(response.data, 'reverse geocoder response')
      if (!isRecord(results) || typeof results.muniCd !== 'string') return null
      // 町名がなければ「−」が入っている
      const town = stringOf(results.lv01Nm)
      return { code: results.muniCd.padStart(5, '0'), town: town === '−' ? undefined : town }
    })
  }

  /** 概況がなくても予報は返す。 */
  private async getOverview(file: string): Promise<string | null> {
    try {
      return await this.getJson(
        `${JMA}/forecast/data/overview_forecast/${file}.json`,
        FORECAST_LIFETIME,
        (overview) => {
          const text = stringOf(expectRecord(overview, 'forecast overview').text)
          if (text === undefined) throw new Error('forecast overviewの本文がありません')
          return text
        }
      )
    } catch (error) {
      this.logger.error('天気概況の取得に失敗しました', error)
      return null
    }
  }
}

/** 市区町村の一次細分区域（class10）と府県予報区（office）をarea.jsonから求める。 */
function resolveForecastArea(
  { class20s, class15s, class10s }: AreaTables,
  municipality: string,
  town: string
): { class20: string; class10: string; office: string } | null {
  const codes = Object.keys(class20s).sort()

  const [part, towns] = SPLIT_PARTS[municipality] ?? []
  let code =
    part !== undefined && new RegExp(`(?:^|[市区町村])(?:大字)?(?:${towns})`).test(town)
      ? part
      : codes.find((candidate) => candidate.startsWith(municipality))
  if (code === undefined && municipality[2] === '1') {
    // 区ごとに載っていない政令市は、区codeの直前にある市codeを使う（14104 中区 → 14100 横浜市）
    const city = codes.findLast(
      (candidate) => candidate.startsWith(municipality.slice(0, 3)) && candidate < municipality
    )
    code = codes.find((candidate) => city !== undefined && candidate.startsWith(city.slice(0, 5)))
  }
  if (code === undefined) {
    return null
  }

  const class10 = parentOf(class15s, parentOf(class20s, code))
  return { class20: code, class10, office: parentOf(class10s, class10) }
}

/** 都道府県を聞かれても予報は1つの一次細分区域のものなので、全域でなければその名前を添える。 */
function forecastTitle(title: string, { class10s }: AreaTables, class10: string): string {
  if (!PREFECTURE.test(title)) return title
  // codeの先頭2桁は都道府県
  const parts = Object.keys(class10s).filter((code) => code.startsWith(class10.slice(0, 2)))
  return parts.length > 1 ? `${title}（${nameOf(class10s, class10)}）` : title
}

/** 「沿岸」「南部」だけではどこか分からないので、地名から府県が分からなければ府県名を付ける。 */
function fullAreaName(name: string, prefecture: string, title: string): string {
  return /[都道府県]$|地方/.test(name) || title.includes(prefecture) ? name : `${prefecture}${name}`
}

function nameOf(table: Record<string, unknown>, code: string): string {
  return stringOf(expectRecord(table[code], `area ${code}`).name) ?? ''
}

/** 分割された部分や政令市の区を、同じ市町村とみなすための名前かcode。 */
function municipalityOf({ class20s }: AreaTables, class20: string): string {
  const row = class20s[class20]
  const name = isRecord(row) ? stringOf(row.name) : undefined
  return /^(.+市).+区$/.exec(name ?? '')?.[1] ?? class20.slice(0, 5)
}

function nearestPoint(
  points: readonly string[],
  [longitude, latitude]: readonly [number, number]
): string | undefined {
  const distance = (point: string) => {
    const coordinates = FORECAST_POINTS[point]?.coordinates
    if (coordinates === undefined) return Infinity
    const east = (coordinates[0] - longitude) * Math.cos((latitude * Math.PI) / 180)
    return Math.hypot(east, coordinates[1] - latitude)
  }
  // 位置の分からない地点だけなら、先頭の代表地点のまま
  return points.reduce<string | undefined>(
    (best, point) => (best === undefined || distance(point) < distance(best) ? point : best),
    undefined
  )
}

/** 府県天気予報。3日目は天気だけがある。 */
function buildShortForecasts(
  report: unknown,
  class10: string,
  point: string
): (ShortForecast & { weatherCode: number })[] {
  const weather = findSeries(report, 'weathers')
  const precipitation = findSeries(report, 'pops')
  const temperature = findSeries(report, 'temps')
  if (weather?.areas.has(class10) !== true) {
    throw new Error(`forecast responseに対象地域 ${class10} がありません`)
  }

  return weather.times.map((time, index) => {
    const day = time.slice(0, 10)
    return {
      date: parseDate(time),
      // 0時が朝の最低、9時が日中の最高。当日の0時には最低気温ではない値が入っている
      minimumTemperature:
        (index > 0 ? valueAt(temperature, point, 'temps', `${day}T00`) : undefined) ?? '--',
      maximumTemperature: valueAt(temperature, point, 'temps', `${day}T09`) ?? '--',
      weather: valueAt(weather, class10, 'weathers', time) ?? '--',
      weatherCode: Number(valueAt(weather, class10, 'weatherCodes', time)),
      precipitationProbabilities: ['00', '06', '12', '18'].map((hour) => {
        const value = valueAt(precipitation, class10, 'pops', `${day}T${hour}`)
        return value === undefined ? '----' : `${value.padStart(3, ' ')}%`
      }),
    }
  })
}

/** 週間天気予報。明日と明後日には信頼度がない。 */
function buildLongForecasts(report: unknown, area: string, point: string): LongForecast[] {
  const weather = findSeries(report, 'reliabilities')
  const temperature = findSeries(report, 'tempsMin')
  if (weather?.areas.has(area) !== true) {
    return []
  }
  return weather.times.map((time) => ({
    date: parseDate(time),
    reliability: valueAt(weather, area, 'reliabilities', time) ?? '-',
    minimumTemperature: valueAt(temperature, point, 'tempsMin', time) ?? '--',
    maximumTemperature: valueAt(temperature, point, 'tempsMax', time) ?? '--',
    precipitationProbability: valueAt(weather, area, 'pops', time) ?? '--',
    weatherCode: Number(valueAt(weather, area, 'weatherCodes', time)),
  }))
}

/** 発表時刻。分からなければ最も古いものとして扱う。 */
function issuedAt(report: unknown): number {
  const time = Date.parse(stringOf(expectRecord(report, 'forecast document').reportDatetime) ?? '')
  return Number.isNaN(time) ? 0 : time
}

/** `key` の値を持つtimeSeriesを探す。 */
function findSeries(report: unknown, key: string): Series | undefined {
  const { timeSeries } = expectRecord(report, 'forecast document')
  if (!Array.isArray(timeSeries)) {
    throw new Error('forecast documentにtimeSeriesがありません')
  }
  for (const value of timeSeries) {
    const series = expectRecord(value, 'forecast timeSeries')
    const rows = recordArray(series.areas).filter((row) => key in row)
    if (rows.length > 0) {
      const areas = rows.map((row) => [expectRecord(row.area, 'forecast area'), row] as const)
      return {
        times: stringArray(series.timeDefines),
        areas: new Map(areas.map(([area, row]) => [stringOf(area.code) ?? '', row])),
        names: new Map(
          areas.map(([area]) => [stringOf(area.code) ?? '', stringOf(area.name) ?? ''])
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

function parseAreaTables(value: unknown): AreaTables {
  const root = expectRecord(value, 'area response')
  return {
    class20s: expectFilledRecord(root.class20s, 'class20s'),
    class15s: expectFilledRecord(root.class15s, 'class15s'),
    class10s: expectFilledRecord(root.class10s, 'class10s'),
    offices: expectFilledRecord(root.offices, 'offices'),
  }
}

/** 府県予報区ごとの配列を1つにまとめる。 */
function parseTableRows(value: unknown): Record<string, unknown>[] {
  const rows = Object.values(expectRecord(value, 'forecast area table')).flatMap(recordArray)
  if (rows.length === 0) throw new Error('forecast area tableが空です')
  return rows
}

function parseWeekAreas(value: unknown): Record<string, string[]> {
  const entries = Object.entries(expectRecord(value, 'week area table'))
    .map(([class10, codes]) => [class10, stringArray(codes)] as const)
    .filter(([, codes]) => codes.length > 0)
  if (entries.length === 0) throw new Error('week area tableが空です')
  return Object.fromEntries(entries)
}

/** [府県天気予報, 週間天気予報]。週間予報はないことがある。 */
function parseForecastDocuments(value: unknown): [short: unknown, weekly: unknown] {
  const [short, weekly = { timeSeries: [] }] = Array.isArray(value) ? (value as unknown[]) : []
  if (findSeries(short, 'weathers') === undefined) {
    throw new Error('forecast API responseの形式が不正です')
  }
  // timeSeriesがなければここで失敗にする
  findSeries(weekly, 'reliabilities')
  return [short, weekly]
}

function dayOf(date: Date): string {
  return format(date, 'yyyy-MM-dd')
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

function expectFilledRecord(value: unknown, name: string): Record<string, unknown> {
  const record = expectRecord(value, name)
  if (Object.keys(record).length === 0) throw new Error(`${name}が空です`)
  return record
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
