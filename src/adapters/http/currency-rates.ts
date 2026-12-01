import type { AxiosInstance } from 'axios'

import type { CurrencyRateProvider, CurrencyRates } from '@/ports/external-services.js'

export class CoinGeckoCurrencyRateProvider implements CurrencyRateProvider {
  constructor(private readonly http: AxiosInstance) {}

  async getRates(): Promise<CurrencyRates> {
    const [bitcoinResponse, fiatResponse] = await Promise.all([
      this.http.get<unknown>('https://api.coingecko.com/api/v3/exchange_rates'),
      this.http.get<unknown>(
        'https://api.coingecko.com/api/v3/simple/price?ids=usd&vs_currencies=jpy'
      ),
    ])

    return {
      btc2usd: readNumber(bitcoinResponse.data, ['rates', 'usd', 'value']),
      btc2jpy: readNumber(bitcoinResponse.data, ['rates', 'jpy', 'value']),
      usd2jpy: readNumber(fiatResponse.data, ['usd', 'jpy']),
    }
  }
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
