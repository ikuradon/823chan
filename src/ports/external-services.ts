import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'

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
  usd2jpy: number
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
  locationTitle: string
  shortForecasts: readonly ShortForecast[]
  longForecasts: readonly LongForecast[]
  overview: string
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

export interface NoteSearch {
  search(keyword: string): Promise<readonly string[]>
}

export interface KeyValueStore {
  set(key: string, value: string | number): Promise<void>
  close(): Promise<void>
}

export interface ReactionProvider {
  randomEmoji(): string
}

export interface Healthcheck {
  ping(): Promise<unknown>
}
