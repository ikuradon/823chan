import type { CommandContext } from '@/core/command.js'
import type { CurrencyRateProvider } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'

const CACHE_SECONDS = 10 * 60
const RETRY_AFTER_FAILURE_SECONDS = 60

export interface ConversionRates {
  updateAt: number
  btc2usd: number
  btc2jpy: number
  usd2jpy: number
}

/** 為替rate。取得に失敗したときは前回の値を返し、それもなければnull。 */
export type RateSource = (
  context: Pick<CommandContext, 'clock' | 'system'>
) => Promise<ConversionRates | null>

/** 聞かれたときだけ取得し、10分間は同じ値を使う。 */
export function createRateSource(provider: CurrencyRateProvider, logger: Logger): RateSource {
  let fetching: Promise<void> | undefined
  let failedAt = Number.NEGATIVE_INFINITY

  return async ({ clock, system }) => {
    const now = clock.unixTime()
    const age = now - system.currencyData.updateAt
    const isFresh = hasRates(system.currencyData) && age >= 0 && age < CACHE_SECONDS
    if (!isFresh && now - failedAt >= RETRY_AFTER_FAILURE_SECONDS) {
      fetching ??= provider
        .getRates()
        .then(
          (rates) => {
            system.currencyData = {
              ...rates,
              usd2jpy: rates.btc2jpy / rates.btc2usd,
              updateAt: clock.unixTime(),
            }
          },
          (error: unknown) => {
            failedAt = clock.unixTime()
            logger.error('為替rateの取得に失敗しました', describeFailure(error))
          }
        )
        .finally(() => {
          fetching = undefined
        })
      await fetching
    }

    const { updateAt, btc2usd, btc2jpy } = system.currencyData
    // 保存済みのusd2jpyは使わず、いつもbitcoinの2つのrateから求める
    return hasRates(system.currencyData)
      ? { updateAt, btc2usd, btc2jpy, usd2jpy: btc2jpy / btc2usd }
      : null
  }
}

/** 通信の失敗はcodeとstatusだけにし、要求先などは記録しない。応答の形の問題は、その文を残す。 */
function describeFailure(error: unknown): Error {
  const { code, status } = Object(error) as { code?: unknown; status?: unknown }
  const parts = [
    typeof code === 'string' ? `code: ${code}` : [],
    typeof status === 'number' ? `status: ${status}` : [],
  ].flat()
  if (parts.length > 0) {
    return new Error(parts.join(', '))
  }
  return new Error(error instanceof Error ? error.message : '不明なerror')
}

function hasRates(rates: { updateAt: number; btc2usd: number; btc2jpy: number }): boolean {
  return rates.updateAt > 0 && rates.btc2usd > 0 && rates.btc2jpy > 0
}
