import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

/** 混み合っていて、今は引き受けられない。 */
export class ServiceBusyError extends Error {
  constructor(message = '混み合っているため受け付けられません') {
    super(message)
    this.name = 'ServiceBusyError'
  }
}

export interface Calculator {
  calculate(input: string): Promise<string>
}

export interface RelayQuery {
  scan(filter: Filter): Promise<Event[]>
  count(filter: Filter): Promise<number>
  metadata(pubkey: string): Promise<Event | null>
}

export interface BlockHeightProvider {
  getBlockHeight(): Promise<number>
}

export interface CurrencyRates {
  btc2usd: number
  btc2jpy: number
}

export interface CurrencyRateProvider {
  getRates(): Promise<CurrencyRates>
}

export interface LocationResult {
  title: string
  coordinates: readonly [longitude: number, latitude: number]
}

export interface LocationProvider {
  find(query: string): Promise<LocationResult | null>
}

export interface ShortForecast {
  date: Date
  minimumTemperature: string
  maximumTemperature: string
  weather: string
  precipitationProbabilities: readonly string[]
  /** 気温と降水確率のない日に補う、週間予報の値。区域はたいてい聞かれた場所より広い。 */
  weekly?: WeeklySupplement
}

export interface WeeklySupplement {
  area: string
  point: string
  minimumTemperature: string
  maximumTemperature: string
  precipitationProbability: string
}

export interface LongForecast {
  date: Date
  reliability: string
  minimumTemperature: string
  maximumTemperature: string
  precipitationProbability: string
  weatherCode: number
}

export interface ForecastReport {
  /** 都道府県を聞かれたときは、予報がその一部のものなら「北海道（石狩地方）」。 */
  locationTitle: string
  shortForecasts: readonly ShortForecast[]
  longForecasts: readonly LongForecast[]
  /** 気温の予報地点。聞かれた市町村の中にあればnull。 */
  shortForecastPoint: string | null
  longForecastPoint: string | null
  /** 週間予報の区域。府県天気予報の区域と同じならnull。 */
  longForecastArea: string | null
  overview: string | null
}

export interface HimawariTarget {
  baseTime: string
  validTime: string
  observedAt: Date
}

export interface HimawariImage {
  target: HimawariTarget
  url: string
}

export interface RadarImage {
  locationTitle: string
  url: string
}

export interface WeatherProvider {
  getForecast(location: string): Promise<ForecastReport | null>
  getWeatherMapUrl(): Promise<string>
  getLatestHimawariTarget(): Promise<HimawariTarget>
  renderHimawari(target: HimawariTarget): Promise<HimawariImage>
  renderRadar(location: string): Promise<RadarImage | null>
}

/**
 * note検索の結果。検索serviceが断った理由はcommandが利用者向けの文言に変える。
 * - `too_expensive`: よく使われる語だけなど、費用が大きすぎて断られた
 * - `invalid_query`: 検索式の構文や指定が受け付けられなかった
 * - `rate_limited`: 要求が多すぎる。`retryAfterSeconds` は分かる場合だけ
 * - `unavailable`: 接続できない、timeout、混雑、不正なresponse、結果が大きすぎて返せない
 */
export type NoteSearchResult =
  | { status: 'found'; noteIds: readonly string[] }
  | { status: 'too_expensive' }
  | { status: 'invalid_query' }
  | { status: 'rate_limited'; retryAfterSeconds?: number }
  | { status: 'unavailable' }

export interface NoteSearch {
  search(keyword: string): Promise<NoteSearchResult>
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>
  /** `lifetimeMs` を過ぎたら消える。指定がなければ消えない。 */
  set(key: string, value: string | number, lifetimeMs?: number): Promise<void>
  delete(keys: readonly string[]): Promise<void>
  /** `prefix` で始まるkeyの一覧。 */
  keys(prefix: string): Promise<string[]>
  close(): Promise<void>
}

export interface Holiday {
  /** 「2027-01-01」の形。 */
  date: string
  name: string
}

export interface HolidayCalendar {
  /** 日付順。取得できないときも、控えを返す。 */
  getHolidays(): Promise<readonly Holiday[]>
}

export interface ReactionProvider {
  randomEmoji(): string
}

export interface Healthcheck {
  ping(): Promise<unknown>
}
