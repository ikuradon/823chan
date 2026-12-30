import { addDays, format, isSameDay } from 'date-fns'

import {
  defineCommand,
  type CommandContext,
  type CommandDefinition,
  type HelpEntry,
} from '@/core/command.js'
import { WEATHER_CODES } from '@/data/weather-codes.js'
import {
  findPhraseBefore,
  parseForecastArguments,
  parseForecastPhrase,
  type ForecastRequest,
} from '@/features/weather/request.js'
import { ServiceBusyError } from '@/ports/external-services.js'
import type {
  ForecastReport,
  LocationProvider,
  ShortForecast,
  WeatherProvider,
  WeeklySupplement,
} from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'

export interface WeatherCommandDependencies {
  locations: LocationProvider
  weather: WeatherProvider
  logger: Logger
}

export function createWeatherCommands(
  dependencies: WeatherCommandDependencies
): CommandDefinition[] {
  const locationHandler = async (context: CommandContext, location: string) => {
    await context.reply(
      await orFailureMessage(dependencies.logger, '場所の検索に失敗しました', async () => {
        const result = await dependencies.locations.find(location)
        return result === null
          ? 'わかりませんでした…'
          : `${location}は${result.title}にあるみたいです！`
      })
    )
    return 'handled' as const
  }

  const commands: CommandDefinition[] = [
    locationCommand('location', /\blocation\s(.+)/i, locationHandler, {
      group: '天気と場所',
      usage: 'location <場所>',
      description: '指定された場所を探します！',
    }),
    defineCommand({
      name: 'location-alias',
      match: (content) => findPhraseBefore(content, 'はどこ')?.phrase ?? null,
      handle: locationHandler,
    }),
    defineCommand({
      name: 'weather',
      help: {
        group: '天気と場所',
        usage: 'weather (forecast|map|himawari|radar) <場所>',
        description: '天気予報・天気図・衛星画像・雨雲画像を表示します！',
      },
      match(content) {
        const match = content.match(/\bweather\s(.+)/i)
        if (match === null) return null
        const [command = '', ...locationParts] = match[1].split(' ')
        return { command, location: locationParts.join(' ') }
      },
      handle: async (context, match) => {
        let message: string
        switch (match.command) {
          case 'forecast':
            message = await forecastMessage(
              dependencies,
              parseForecastArguments(match.location),
              context.clock.now()
            )
            break
          case 'map':
            message = await weatherMapMessage(dependencies)
            break
          case 'himawari':
            message = await himawariMessage(dependencies, context.system.himawariCache)
            break
          case 'radar':
            message =
              match.location.length === 0
                ? '場所が不明です…'
                : await radarMessage(dependencies, match.location)
            break
          default:
            message = 'コマンドが不明です…'
        }
        await context.reply(message)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'weather-forecast-alias',
      match(content) {
        const found = findPhraseBefore(content, 'の天気', '図')
        return found && parseForecastPhrase(found.before, found.phrase)
      },
      handle: async (context, request) => {
        await context.reply(await forecastMessage(dependencies, request, context.clock.now()))
        return 'handled'
      },
    }),
    defineCommand({
      name: 'weather-map-alias',
      match: regexMatch(/天気図/i),
      handle: async (context) => {
        await context.reply(await weatherMapMessage(dependencies))
        return 'handled'
      },
    }),
    defineCommand({
      name: 'weather-himawari-alias',
      match: regexMatch(/ひまわり/i),
      handle: async (context) => {
        await context.reply(await himawariMessage(dependencies, context.system.himawariCache))
        return 'handled'
      },
    }),
  ]

  return commands
}

export function formatForecast(report: ForecastReport): string {
  const lines = [`${report.locationTitle}の天気です！ (気象庁情報)`]

  const pushShortForecast = (forecast: ShortForecast, probabilities: string) => {
    lines.push(
      `${format(forecast.date, 'yyyy-MM-dd')} ${forecast.minimumTemperature}/${
        forecast.maximumTemperature
      } ${forecast.weather}`,
      probabilities
    )
  }
  const complete = report.shortForecasts.filter(({ weekly }) => weekly === undefined)
  for (const forecast of complete) {
    pushShortForecast(forecast, `降水確率: ${forecast.precipitationProbabilities.join(' / ')}`)
  }
  if (report.shortForecastPoint !== null && complete.length > 0) {
    lines.push(`気温は${report.shortForecastPoint}の予想です`)
  }
  // 地点の行は上の日の気温のこと。週間予報で補う日は、その行に区域と地点を書く
  for (const forecast of report.shortForecasts) {
    if (forecast.weekly !== undefined) {
      pushShortForecast(forecast, formatWeeklySupplement(forecast.weekly))
    }
  }

  if (report.shortForecasts.length > 0 && report.longForecasts.length > 0) {
    lines.push('---------------')
  }
  for (const forecast of report.longForecasts) {
    const weather = WEATHER_CODES[forecast.weatherCode]?.[3] ?? String(forecast.weatherCode)
    lines.push(
      `${format(forecast.date, 'yyyy-MM-dd')} (${forecast.reliability}) ${
        forecast.minimumTemperature
      }/${forecast.maximumTemperature} ${forecast.precipitationProbability}% ${weather}`
    )
  }
  if (report.longForecasts.length > 0) {
    const { longForecastArea: area, shortForecastPoint, shortForecasts } = report
    // 上の日と同じ地点なら、もう書いてある
    const point =
      shortForecasts.length > 0 && report.longForecastPoint === shortForecastPoint
        ? null
        : report.longForecastPoint
    if (area !== null) {
      lines.push(
        point === null
          ? `週間予報は${area}の予報です`
          : `週間予報は${area}、気温は${point}の予想です`
      )
    } else if (point !== null) {
      lines.push(`気温は${point}の予想です`)
    }
  }
  if (report.overview !== null) lines.push('---------------', report.overview)
  return lines.join('\n')
}

function formatWeeklySupplement(weekly: WeeklySupplement): string {
  const temperatures = `${weekly.minimumTemperature}/${weekly.maximumTemperature}`
  const parts = [
    weekly.precipitationProbability === '--'
      ? []
      : `${weekly.area}の降水確率 ${weekly.precipitationProbability}%`,
    temperatures === '--/--' ? [] : `${weekly.point}の気温 ${temperatures}`,
  ]
  return `週間予報: ${parts.flat().join(' / ')}`
}

/** 聞かれた日の行だけにする。その日の予報がなければ全体を返す。 */
function onlyDay(report: ForecastReport, day: Date): ForecastReport {
  const shortForecasts = report.shortForecasts.filter(({ date }) => isSameDay(date, day))
  const longForecasts = report.longForecasts.filter(({ date }) => isSameDay(date, day))
  return shortForecasts.length + longForecasts.length === 0
    ? report
    : { ...report, shortForecasts, longForecasts, overview: null }
}

/** 失敗の理由はlogに残し、利用者には決まった文を返す。 */
async function orFailureMessage(
  logger: Logger,
  logMessage: string,
  createMessage: () => Promise<string>
): Promise<string> {
  try {
    return await createMessage()
  } catch (error) {
    if (error instanceof ServiceBusyError) {
      return '画像の作成が混み合っています…\n少し待ってからもう一度試してください！'
    }
    logger.error(logMessage, error)
    return '何か問題が発生しました…'
  }
}

function forecastMessage(
  { weather, logger }: WeatherCommandDependencies,
  { place, day }: ForecastRequest,
  now: Date
): Promise<string> {
  return orFailureMessage(logger, '天気予報の取得に失敗しました', async () => {
    if (place === '') return '場所が不明です…'
    const report = await weather.getForecast(place)
    if (report === null) return '知らない場所です…'
    return formatForecast(day === undefined ? report : onlyDay(report, addDays(now, day)))
  })
}

function weatherMapMessage({ weather, logger }: WeatherCommandDependencies): Promise<string> {
  return orFailureMessage(
    logger,
    '天気図の取得に失敗しました',
    async () => `現在の天気図です！\n${await weather.getWeatherMapUrl()}`
  )
}

function himawariMessage(
  { weather, logger }: WeatherCommandDependencies,
  cache: { lastHimawariDate: number; lastHimawariUrl: string }
): Promise<string> {
  return orFailureMessage(logger, 'ひまわり画像の生成に失敗しました', async () => {
    const target = await weather.getLatestHimawariTarget()
    const targetUnixTime = Math.floor(target.observedAt.getTime() / 1_000)

    if (targetUnixTime > cache.lastHimawariDate) {
      const image = await weather.renderHimawari(target)
      cache.lastHimawariDate = targetUnixTime
      cache.lastHimawariUrl = image.url
    }

    return `${format(target.observedAt, 'yyyy-MM-dd HH:mm')}現在の気象衛星ひまわりの画像です！\n${
      cache.lastHimawariUrl
    }`
  })
}

function radarMessage(
  { weather, logger }: WeatherCommandDependencies,
  location: string
): Promise<string> {
  return orFailureMessage(logger, '雨雲画像の生成に失敗しました', async () => {
    const image = await weather.renderRadar(location)
    return image === null
      ? '知らない場所です…'
      : `${image.locationTitle}付近の雨雲の状態です！ (気象庁情報)\n${image.url}`
  })
}

function locationCommand(
  name: string,
  pattern: RegExp,
  handle: (context: CommandContext, location: string) => Promise<'handled' | 'skipped'>,
  help?: HelpEntry
): CommandDefinition {
  return defineCommand({
    name,
    ...(help === undefined ? {} : { help }),
    match(content) {
      return content.match(pattern)?.[1] ?? null
    },
    handle,
  })
}

function regexMatch(pattern: RegExp): (content: string) => RegExpMatchArray | null {
  return (content) => content.match(pattern)
}
