import type { AxiosInstance } from 'axios'

import type { CurrencyRateProvider, CurrencyRates } from '@/ports/external-services.js'

export class CoinGeckoCurrencyRateProvider implements CurrencyRateProvider {
  constructor(private readonly http: AxiosInstance) {}

  async getRates(): Promise<CurrencyRates> {
    const { data } = await this.http.get<unknown>('https://api.coingecko.com/api/v3/exchange_rates')
    return {
      btc2usd: readRate(data, 'usd'),
      btc2jpy: readRate(data, 'jpy'),
    }
  }
}

function readRate(response: unknown, currency: string): number {
  const rate = readNumber(response, ['rates', currency, 'value'])
  if (rate <= 0) {
    throw new Error(`currency API responseの${currency}が正の数ではありません`)
  }
  return rate
}

function readNumber(value: unknown, path: readonly string[]): number {
  let current = value
  for (const segment of path) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) {
      throw new Error(`currency API responseに${path.join('.')}がありません`)
    }
    current = (current as Record<string, unknown>)[segment]
  }

  const parsed = Number(current)
  if (!Number.isFinite(parsed)) {
    throw new Error(`currency API responseの${path.join('.')}が数値ではありません`)
  }
  return parsed
}
