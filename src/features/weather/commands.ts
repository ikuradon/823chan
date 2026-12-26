import { format } from 'date-fns'

import { defineCommand, type CommandContext, type CommandDefinition } from '@/core/command.js'
import { WEATHER_CODES } from '@/data/weather-codes.js'
import type {
  ForecastReport,
  LocationProvider,
  WeatherProvider,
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
    const result = await dependencies.locations.find(location)
    await context.reply(
      result === null ? 'わかりませんでした…' : `${location}は${result.title}にあるみたいです！`
    )
    return 'handled' as const
  }

  const commands: CommandDefinition[] = [
    locationCommand('location', /\blocation\s(.+)/i, locationHandler, {
      usage: 'location <場所>',
      description: '指定された場所を探します！',
    }),
    locationCommand('location-alias', /(\S+)はどこ/i, locationHandler),
    defineCommand({
      name: 'weather',
      help: {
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
            message =
              match.location.length === 0
                ? '場所が不明です…'
                : await forecastMessage(dependencies, match.location)
            break
          case 'map':
            message = await weatherMapMessage(dependencies.weather)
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
    locationCommand('weather-forecast-alias', /(\S+)の天気/i, async (context, location) => {
      await context.reply(await forecastMessage(dependencies, location))
      return 'handled'
    }),
    defineCommand({
      name: 'weather-map-alias',
      match: regexMatch(/天気図/i),
      handle: async (context) => {
        await context.reply(await weatherMapMessage(dependencies.weather))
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

  for (const forecast of report.shortForecasts) {
    lines.push(
      `${format(forecast.date, 'yyyy-MM-dd')} ${forecast.minimumTemperature}/${
        forecast.maximumTemperature
      } ${forecast.weather}`,
      `降水確率: ${forecast.precipitationProbabilities.join(' / ')}`
    )
  }

  lines.push('---------------')
  for (const forecast of report.longForecasts) {
    const weather = WEATHER_CODES[forecast.weatherCode]?.[3] ?? String(forecast.weatherCode)
    lines.push(
      `${format(forecast.date, 'yyyy-MM-dd')} (${forecast.reliability}) ${
        forecast.minimumTemperature
      }/${forecast.maximumTemperature} ${forecast.precipitationProbability}% ${weather}`
    )
  }
  lines.push('---------------', report.overview)
  return lines.join('\n')
}

async function forecastMessage(
  dependencies: WeatherCommandDependencies,
  location: string
): Promise<string> {
  try {
    const report = await dependencies.weather.getForecast(location)
    return report === null ? '知らない場所です…' : formatForecast(report)
  } catch (error) {
    dependencies.logger.error('天気予報の取得に失敗しました', error)
    return '何か問題が発生しました…'
  }
}

async function weatherMapMessage(weather: WeatherProvider): Promise<string> {
  return `現在の天気図です！\n${await weather.getWeatherMapUrl()}`
}

async function himawariMessage(
  dependencies: WeatherCommandDependencies,
  cache: { lastHimawariDate: number; lastHimawariUrl: string }
): Promise<string> {
  try {
    const target = await dependencies.weather.getLatestHimawariTarget()
    const targetUnixTime = Math.floor(target.observedAt.getTime() / 1_000)

    if (targetUnixTime > cache.lastHimawariDate) {
      const image = await dependencies.weather.renderHimawari(target)
      cache.lastHimawariDate = targetUnixTime
      cache.lastHimawariUrl = image.url
    }

    return `${format(target.observedAt, 'yyyy-MM-dd HH:mm')}現在の気象衛星ひまわりの画像です！\n${
      cache.lastHimawariUrl
    }`
  } catch (error) {
    dependencies.logger.error('ひまわり画像の生成に失敗しました', error)
    return '何か問題が発生しました…'
  }
}

async function radarMessage(
  dependencies: WeatherCommandDependencies,
  location: string
): Promise<string> {
  try {
    const image = await dependencies.weather.renderRadar(location)
    return image === null
      ? '知らない場所です…'
      : `${image.locationTitle}付近の雨雲の状態です！ (気象庁情報)\n${image.url}`
  } catch (error) {
    dependencies.logger.error('雨雲画像の生成に失敗しました', error)
    return '何か問題が発生しました…'
  }
}

function locationCommand(
  name: string,
  pattern: RegExp,
  handle: (context: CommandContext, location: string) => Promise<'handled' | 'skipped'>,
  help?: { usage: string; description: string }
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
