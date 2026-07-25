import { format, fromUnixTime } from 'date-fns'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import type { CurrencyData } from '@/core/state.js'

type Currency = 'sat' | 'btc' | 'jpy' | 'usd'

export function createCurrencyCommands(): CommandDefinition[] {
  return [
    defineCommand({
      name: 'fiat-conversion',
      help: {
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
          price: Number(rawPrice.join(' ')),
        }
      },
      handle: async (context, match) => {
        const message =
          match.currency === null
            ? 'わかりませんでした…'
            : formatConversions(match.currency, match.price, context.system.currencyData)
        await context.reply(message)
        return 'handled'
      },
    }),
    simpleConversionCommand('sat', /\bsatconv\s(\d+)\b/i),
    simpleConversionCommand('jpy', /\bjpyconv\s(\d+)\b/i),
    simpleConversionCommand('usd', /\busdconv\s(\d+)\b/i),
  ]
}

export function btcToSatoshi(bitcoin: number): number {
  return bitcoin * 100_000_000
}

export function satoshiToBitcoin(satoshi: number): number {
  return satoshi / 100_000_000
}

function simpleConversionCommand(currency: Exclude<Currency, 'btc'>, pattern: RegExp) {
  return defineCommand({
    name: `${currency}-conversion`,
    match(content) {
      const match = content.match(pattern)
      return match === null ? null : Number(match[1])
    },
    handle: async (context, price) => {
      if (context.system.currencyData.updateAt === 0) {
        return 'skipped'
      }
      await context.reply(formatCompactConversion(currency, price, context.system.currencyData))
      return 'handled'
    },
  })
}

function parseCurrency(value: string): Currency | null {
  if (/(yen|jpy)/i.test(value)) return 'jpy'
  if (/(dollar|usd)/i.test(value)) return 'usd'
  if (/sat/i.test(value)) return 'sat'
  if (/(btc|bitcoin)/i.test(value)) return 'btc'
  return null
}

function formatConversions(currency: Currency, price: number, rates: CurrencyData): string {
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
  rates: CurrencyData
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
