import type { AxiosInstance } from 'axios'

import { BUNDLED_HOLIDAYS } from '@/data/holidays.js'
import type { Holiday, HolidayCalendar } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'

const CSV_URL = 'https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv'
const DAY_MS = 24 * 60 * 60 * 1_000
/** 翌年分が加わるのは年に1度なので、週に1度だけ確かめる。 */
const LIFETIME_MS = 7 * DAY_MS
const RETRY_AFTER_FAILURE_MS = 60 * 60 * 1_000

/** 内閣府の祝日一覧。聞かれたときに取得し、取得できなければ前に読んだものか控えを使う。 */
export class CabinetOfficeHolidayCalendar implements HolidayCalendar {
  private holidays: readonly Holiday[] = BUNDLED_HOLIDAYS
  private expiresAt = 0
  private fetching: Promise<void> | undefined

  constructor(
    private readonly http: AxiosInstance,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now
  ) {}

  async getHolidays(): Promise<readonly Holiday[]> {
    if (this.now() >= this.expiresAt) {
      this.fetching ??= this.refresh().finally(() => {
        this.fetching = undefined
      })
      await this.fetching
    }
    return this.holidays
  }

  private async refresh(): Promise<void> {
    try {
      const { data } = await this.http.get<ArrayBuffer>(CSV_URL, {
        responseType: 'arraybuffer',
        timeout: 5_000,
        maxContentLength: 1_000_000,
      })
      this.holidays = parseHolidays(data)
      this.expiresAt = this.now() + LIFETIME_MS
    } catch (error) {
      this.expiresAt = this.now() + RETRY_AFTER_FAILURE_MS
      this.logger.error('祝日の一覧の取得に失敗しました', error)
    }
  }
}

/** 形の違う行があるものや、控えより古いものは使わない。 */
export function parseHolidays(data: ArrayBuffer | Uint8Array): Holiday[] {
  const [, ...lines] = new TextDecoder('shift_jis').decode(data).trim().split(/\r?\n/)
  const holidays = lines.map((line) => {
    const match = /^(\d{4})\/(\d{1,2})\/(\d{1,2}),([\p{L}（）]{1,20})$/u.exec(line)
    if (match === null) {
      throw new Error('祝日の一覧に読めない行があります')
    }
    const [, year, month, day, name] = match
    return { date: `${year}-${month!.padStart(2, '0')}-${day!.padStart(2, '0')}`, name: name! }
  })
  holidays.sort((a, b) => a.date.localeCompare(b.date))
  const last = holidays.at(-1)
  if (last === undefined || last.date < BUNDLED_HOLIDAYS.at(-1)!.date) {
    throw new Error('祝日の一覧が、控えより古いものです')
  }
  return holidays
}
