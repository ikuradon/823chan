import { format, fromUnixTime } from 'date-fns'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import type { CurrencyRateProvider } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'
import { type ConversionRates, createRateSource, type RateSource } from './rates.js'

type Currency = 'sat' | 'btc' | 'jpy' | 'usd'

export interface CurrencyCommandDependencies {
  rates: CurrencyRateProvider
  logger: Logger
}

const NOT_UNDERSTOOD = 'わかりませんでした…'
const RATES_UNAVAILABLE = '取得に失敗しました…'

export function createCurrencyCommands(
  dependencies: CurrencyCommandDependencies
): CommandDefinition[] {
  const rateSource = createRateSource(dependencies.rates, dependencies.logger)
  return [
    defineCommand({
      name: 'fiat-conversion',
      help: {
        group: 'しらべる',
        usage: 'fiatconv (sat|btc|jpy|usd) <金額>',
        description: '通貨変換をします！(Powered by CoinGecko)',
      },
      match(content) {
        const match = content.match(/\bfiatconv\s(.+)/i)
        if (match === null) {
          return null
        }
        const [rawCurrency = '', ...rawPrice] = match[1].split(' ')
        return {
          currency: parseCurrency(rawCurrency),
          price: parsePrice(rawPrice.join(' ')),
        }
      },
      handle: async (context, match) => {
        const { currency, price } = match
        if (currency === null || price === null) {
          await context.reply(NOT_UNDERSTOOD)
          return 'handled'
        }
        const rates = await rateSource(context)
        await context.reply(
          rates === null ? RATES_UNAVAILABLE : formatConversions(currency, price, rates)
        )
        return 'handled'
      },
    }),
    simpleConversionCommand(rateSource, 'sat', /\bsatconv\s(\d{1,3}(?:,\d{3})+|\d+)\b/i),
    simpleConversionCommand(rateSource, 'jpy', /\bjpyconv\s(\d{1,3}(?:,\d{3})+|\d+)\b/i),
    simpleConversionCommand(rateSource, 'usd', /\busdconv\s(\d{1,3}(?:,\d{3})+|\d+)\b/i),
  ]
}

export function btcToSatoshi(bitcoin: number): number {
  return bitcoin * 100_000_000
}

export function satoshiToBitcoin(satoshi: number): number {
  return satoshi / 100_000_000
}

function simpleConversionCommand(
  rateSource: RateSource,
  currency: Exclude<Currency, 'btc'>,
  pattern: RegExp
) {
  return defineCommand({
    name: `${currency}-conversion`,
    match(content) {
      const match = content.match(pattern)
      return match === null ? null : { price: parsePrice(match[1]) }
    },
    handle: async (context, { price }) => {
      if (price === null) {
        await context.reply(NOT_UNDERSTOOD)
        return 'handled'
      }
      const rates = await rateSource(context)
      await context.reply(
        rates === null ? RATES_UNAVAILABLE : formatCompactConversion(currency, price, rates)
      )
      return 'handled'
    },
  })
}

/** 3桁ごとの「,」は読み飛ばす。数として読めなければnull。 */
function parsePrice(value: string): number | null {
  const digits = value.replace(/^\s*[-+]?\d{1,3}(?:,\d{3})+(?!\d)/, (grouped) =>
    grouped.replaceAll(',', '')
  )
  const price = digits.trim() === '' ? Number.NaN : Number(digits)
  return Number.isFinite(price) ? price : null
}

function parseCurrency(value: string): Currency | null {
  if (/(yen|jpy)/i.test(value)) return 'jpy'
  if (/(dollar|usd)/i.test(value)) return 'usd'
  if (/sat/i.test(value)) return 'sat'
  if (/(btc|bitcoin)/i.test(value)) return 'btc'
  return null
}

function formatConversions(currency: Currency, price: number, rates: ConversionRates): string {
  const updateAt = format(fromUnixTime(rates.updateAt), 'yyyy-MM-dd HH:mm')
  const suffix = `\nupdate at: ${updateAt}\nPowered by CoinGecko`

  switch (currency) {
    case 'sat': {
      const usd = satoshiToBitcoin(price) * rates.btc2usd
      const jpy = satoshiToBitcoin(price) * rates.btc2jpy
      return `丰${price} は 日本円で${jpy}、USドルで${usd}でした！${suffix}`
    }
    case 'btc': {
      return `₿${price} は 日本円で${price * rates.btc2jpy}、USドルで${
        price * rates.btc2usd
      }でした！${suffix}`
    }
    case 'jpy': {
      const usd = price / rates.usd2jpy
      const satoshi = btcToSatoshi(price / rates.btc2jpy)
      return `￥${price} は Satoshiで${satoshi}、USドルで${usd}でした！${suffix}`
    }
    case 'usd': {
      const jpy = price * rates.usd2jpy
      const satoshi = btcToSatoshi(price / rates.btc2usd)
      return `＄${price} は Satoshiで${satoshi}、日本円で${jpy}でした！${suffix}`
    }
  }
}

function formatCompactConversion(
  currency: Exclude<Currency, 'btc'>,
  price: number,
  rates: ConversionRates
): string {
  const updateAt = format(fromUnixTime(rates.updateAt), 'yyyy-MM-dd HH:mm')
  const suffix = `\nupdate at: ${updateAt}\nPowered by CoinGecko`

  switch (currency) {
    case 'sat':
      return `丰${price} = ￥${satoshiToBitcoin(price) * rates.btc2jpy} ＄${
        satoshiToBitcoin(price) * rates.btc2usd
      }${suffix}`
    case 'jpy':
      return `￥${price} = 丰${btcToSatoshi(price / rates.btc2jpy)} ＄${
        price / rates.usd2jpy
      }${suffix}`
    case 'usd':
      return `＄${price} = 丰${btcToSatoshi(price / rates.btc2usd)} ￥${
        price * rates.usd2jpy
      }${suffix}`
  }
}
