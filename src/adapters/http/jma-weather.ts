import { parse } from 'date-fns'
import type { AxiosInstance } from 'axios'
import StaticMaps from 'staticmaps'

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
import { ImageHost } from '@/adapters/http/image-host.js'

interface ForecastArea {
  code?: string
  weathers: string[]
  pops: string[]
  temps: string[]
  reliabilities: string[]
  weatherCodes: string[]
  tempsMin: string[]
  tempsMax: string[]
}

interface ForecastTimeSeries {
  timeDefines: string[]
  areas: ForecastArea[]
}

interface ForecastDocument {
  timeSeries: ForecastTimeSeries[]
}

export class JmaWeatherProvider implements WeatherProvider {
  constructor(
    private readonly http: AxiosInstance,
    private readonly locations: LocationProvider,
    private readonly imageHost: ImageHost,
    private readonly clock: Clock
  ) {}

  async getForecast(location: string): Promise<ForecastReport | null> {
    const place = await this.locations.find(location)
    if (place === null) {
      return null
    }

    const municipalityCode = await this.getMunicipalityCode(place.coordinates)
    const { class10Code, officeCode } = await this.resolveForecastArea(municipalityCode)
    const response = await this.http.get<unknown>(
      `https://www.jma.go.jp/bosai/forecast/data/forecast/${officeCode}.json`
    )
    if (!Array.isArray(response.data) || response.data.length < 2) {
      throw new Error('forecast API responseの形式が不正です')
    }

    const shortDocument = normalizeForecastDocument(response.data[0])
    const longDocument = normalizeForecastDocument(response.data[1])
    const shortForecasts = this.buildShortForecasts(shortDocument, class10Code)
    const longForecasts = this.buildLongForecasts(longDocument, shortForecasts.areaIndex)
    const overview = await this.getOverview(officeCode)

    return {
      locationTitle: place.title,
      shortForecasts: shortForecasts.forecasts,
      longForecasts,
      overview,
    }
  }

  async getWeatherMapUrl(): Promise<string> {
    const response = await this.http.get<unknown>(
      'https://www.jma.go.jp/bosai/weather_map/data/list.json'
    )
    const root = expectRecord(response.data, 'weather map response')
    const near = expectRecord(root.near, 'weather map near')
    const maps = stringArray(near.now)
    const latest = maps.at(-1)
    if (latest === undefined) {
      throw new Error('weather mapが見つかりません')
    }
    return `https://www.jma.go.jp/bosai/weather_map/data/png/${latest}`
  }

  async getLatestHimawariTarget(): Promise<HimawariTarget> {
    const response = await this.http.get<unknown>(
      'https://www.jma.go.jp/bosai/himawari/data/satimg/targetTimes_fd.json'
    )
    const target = parseTargetTime(lastArrayItem(response.data, 'himawari target'))
    const observedAt = parse(`${target.baseTime}Z`, 'yyyyMMddHHmmssX', this.clock.now())
    if (Number.isNaN(observedAt.getTime())) {
      throw new Error('himawariの観測時刻が不正です')
    }
    return { ...target, observedAt }
  }

  async renderHimawari(target: HimawariTarget): Promise<HimawariImage> {
    const baseUrl =
      `https://www.jma.go.jp/bosai/himawari/data/satimg/${target.baseTime}` +
      `/fd/${target.validTime}/B13/TBB/`
    const map = new StaticMaps({
      width: 1024,
      height: 1024,
      tileLayers: [
        { tileUrl: `${baseUrl}{z}/{x}/{y}.jpg` },
        { tileUrl: 'https://www.jma.go.jp/tile/jma/sat/{z}/{x}/{y}.png' },
      ],
    })
    await map.render([137, 34.5], 5)
    const buffer = await map.image.buffer('image/webp')
    const url = await this.imageHost.upload(`himawari-${target.baseTime}`, buffer)
    return { target, url }
  }

  async renderRadar(location: string): Promise<RadarImage | null> {
    const place = await this.locations.find(location)
    if (place === null) {
      return null
    }

    const response = await this.http.get<unknown>(
      'https://www.jma.go.jp/bosai/jmatile/data/nowc/targetTimes_N1.json'
    )
    const target = parseTargetTime(firstArrayItem(response.data, 'radar target'))
    const radarUrl =
      `https://www.jma.go.jp/bosai/jmatile/data/nowc/${target.baseTime}` +
      `/none/${target.validTime}/surf/hrpns/`
    const map = new StaticMaps({
      width: 1024,
      height: 1024,
      tileLayers: [
        { tileUrl: 'https://www.jma.go.jp/tile/gsi/pale/{z}/{x}/{y}.png' },
        { tileUrl: `${radarUrl}{z}/{x}/{y}.png` },
        {
          tileUrl:
            'https://www.jma.go.jp/bosai/jmatile/data/map/none/none/none/surf/mask/{z}/{x}/{y}.png',
        },
      ],
    })
    await map.render([...place.coordinates], 9)
    const buffer = await map.image.buffer('image/webp')
    const url = await this.imageHost.upload(`radar-${this.clock.unixTime()}`, buffer)

    return {
      locationTitle: place.title,
      url,
    }
  }

  private async getMunicipalityCode(
    coordinates: readonly [longitude: number, latitude: number]
  ): Promise<string> {
    const response = await this.http.get<unknown>(
      'https://mreversegeocoder.gsi.go.jp/reverse-geocoder/LonLatToAddress',
      {
        params: {
          lon: coordinates[0],
          lat: coordinates[1],
        },
      }
    )
    const root = expectRecord(response.data, 'reverse geocoder response')
    const results = expectRecord(root.results, 'reverse geocoder results')
    if (typeof results.muniCd !== 'string' && typeof results.muniCd !== 'number') {
      throw new Error('municipality codeが見つかりません')
    }
    return `${results.muniCd}00`
  }

  private async resolveForecastArea(
    municipalityCode: string
  ): Promise<{ class10Code: string; officeCode: string }> {
    const response = await this.http.get<unknown>(
      'https://www.jma.go.jp/bosai/common/const/area.json'
    )
    const root = expectRecord(response.data, 'area response')
    const class20s = normalizeParentMap(root.class20s)
    const class15s = normalizeParentMap(root.class15s)
    const class10s = normalizeParentMap(root.class10s)

    const requestedCode = Number(municipalityCode)
    const class20Code = Object.keys(class20s)
      .filter((code) => Number(code) <= requestedCode)
      .sort((left, right) => Number(right) - Number(left))[0]
    if (class20Code === undefined) {
      throw new Error('forecast areaを解決できません')
    }

    const class15Code = class20s[class20Code]
    const class10Code = class15s[class15Code]
    const officeCode = class10s[class10Code]
    if (class15Code === undefined || class10Code === undefined || officeCode === undefined) {
      throw new Error('forecast areaのparentを解決できません')
    }

    return { class10Code, officeCode }
  }

  private buildShortForecasts(
    document: ForecastDocument,
    class10Code: string
  ): { forecasts: ShortForecast[]; areaIndex: number } {
    const weatherSeries = requiredAt(document.timeSeries, 0, 'short weather series')
    const precipitationSeries = requiredAt(document.timeSeries, 1, 'short precipitation series')
    const temperatureSeries = requiredAt(document.timeSeries, 2, 'short temperature series')
    const areaIndex = weatherSeries.areas.findIndex((area) => area.code === class10Code)
    if (areaIndex < 0) {
      throw new Error('forecast responseに対象地域がありません')
    }

    const temperatures = [
      ...requiredAt(temperatureSeries.areas, areaIndex, 'temperature area').temps,
    ]
    const hour = this.clock.now().getHours()
    if (hour >= 9 && hour < 18) {
      temperatures.splice(1, 1)
    }
    while (temperatures.length < 4) {
      temperatures.unshift('--')
    }

    const precipitationProbabilities = [
      ...requiredAt(precipitationSeries.areas, areaIndex, 'precipitation area').pops,
    ].map((value) => `${value.padStart(3, ' ')}%`)
    while (precipitationProbabilities.length < 8) {
      precipitationProbabilities.unshift('----')
    }

    const weatherArea = requiredAt(weatherSeries.areas, areaIndex, 'weather area')
    return {
      areaIndex,
      forecasts: [0, 1].map((index) => ({
        date: parseDate(requiredAt(weatherSeries.timeDefines, index, 'short date')),
        minimumTemperature: requiredAt(temperatures, index * 2, 'minimum temperature'),
        maximumTemperature: requiredAt(temperatures, index * 2 + 1, 'maximum temperature'),
        weather: requiredAt(weatherArea.weathers, index, 'weather'),
        precipitationProbabilities: precipitationProbabilities.slice(index * 4, index * 4 + 4),
      })),
    }
  }

  private buildLongForecasts(document: ForecastDocument, areaIndex: number): LongForecast[] {
    const weatherSeries = requiredAt(document.timeSeries, 0, 'long weather series')
    const temperatureSeries = requiredAt(document.timeSeries, 1, 'long temperature series')
    const weatherArea = requiredAt(weatherSeries.areas, areaIndex, 'long weather area')
    const temperatureArea = requiredAt(temperatureSeries.areas, areaIndex, 'long temperature area')

    return weatherSeries.timeDefines.slice(2).map((time, offset) => {
      const index = offset + 2
      return {
        date: parseDate(time),
        reliability: requiredAt(weatherArea.reliabilities, index, 'reliability'),
        minimumTemperature: requiredAt(temperatureArea.tempsMin, index, 'long minimum temperature'),
        maximumTemperature: requiredAt(temperatureArea.tempsMax, index, 'long maximum temperature'),
        precipitationProbability: requiredAt(
          weatherArea.pops,
          index,
          'long precipitation probability'
        ),
        weatherCode: Number(requiredAt(weatherArea.weatherCodes, index, 'weather code')),
      }
    })
  }

  private async getOverview(officeCode: string): Promise<string> {
    const response = await this.http.get<unknown>(
      `https://www.jma.go.jp/bosai/forecast/data/overview_forecast/${officeCode}.json`
    )
    const root = expectRecord(response.data, 'forecast overview')
    if (typeof root.text !== 'string') {
      throw new Error('forecast overviewにtextがありません')
    }
    return root.text
  }
}

function normalizeForecastDocument(value: unknown): ForecastDocument {
  const root = expectRecord(value, 'forecast document')
  if (!Array.isArray(root.timeSeries)) {
    throw new Error('forecast documentにtimeSeriesがありません')
  }

  return {
    timeSeries: root.timeSeries.map((timeSeriesValue) => {
      const timeSeries = expectRecord(timeSeriesValue, 'forecast timeSeries')
      if (!Array.isArray(timeSeries.areas)) {
        throw new Error('forecast timeSeriesにareasがありません')
      }
      return {
        timeDefines: stringArray(timeSeries.timeDefines),
        areas: timeSeries.areas.map(normalizeForecastArea),
      }
    }),
  }
}

function normalizeForecastArea(value: unknown): ForecastArea {
  const area = expectRecord(value, 'forecast area')
  const areaIdentity = isRecord(area.area) ? area.area : {}
  return {
    ...(typeof areaIdentity.code === 'string' ? { code: areaIdentity.code } : {}),
    weathers: stringArray(area.weathers),
    pops: stringArray(area.pops),
    temps: stringArray(area.temps),
    reliabilities: stringArray(area.reliabilities),
    weatherCodes: stringArray(area.weatherCodes),
    tempsMin: stringArray(area.tempsMin),
    tempsMax: stringArray(area.tempsMax),
  }
}

function normalizeParentMap(value: unknown): Record<string, string> {
  const source = expectRecord(value, 'area parent map')
  return Object.fromEntries(
    Object.entries(source).map(([code, entry]) => {
      const record = expectRecord(entry, `area ${code}`)
      if (typeof record.parent !== 'string') {
        throw new Error(`area ${code}にparentがありません`)
      }
      return [code, record.parent]
    })
  )
}

function parseTargetTime(value: unknown): { baseTime: string; validTime: string } {
  const target = expectRecord(value, 'target time')
  if (typeof target.basetime !== 'string' || typeof target.validtime !== 'string') {
    throw new Error('target timeの形式が不正です')
  }
  return {
    baseTime: target.basetime,
    validTime: target.validtime,
  }
}

function parseDate(value: string): Date {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error('forecast dateが不正です')
  }
  return date
}

function requiredAt<T>(values: readonly T[], index: number, name: string): T {
  const value = values[index]
  if (value === undefined) {
    throw new Error(`${name}が見つかりません`)
  }
  return value
}

function firstArrayItem(value: unknown, name: string): unknown {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${name}が見つかりません`)
  }
  return value[0]
}

function lastArrayItem(value: unknown, name: string): unknown {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${name}が見つかりません`)
  }
  return value.at(-1)
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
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
