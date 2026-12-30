import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AxiosInstance } from 'axios'

import { CabinetOfficeHolidayCalendar, parseHolidays } from '@/adapters/http/holidays.js'
import { BUNDLED_HOLIDAYS } from '@/data/holidays.js'

const DAY = 24 * 60 * 60 * 1_000
/** 「見出し」「元日」のShift_JIS。 */
const HEADER = [0x8c, 0xa9, 0x8f, 0x6f, 0x82, 0xb5]
const NEW_YEAR = [0x8c, 0xb3, 0x93, 0xfa]
const csv = (...dates: string[]) =>
  Uint8Array.from([
    ...HEADER,
    ...dates.flatMap((date) => [...Buffer.from(`\r\n${date},`), ...NEW_YEAR]),
  ])

describe('祝日の一覧', () => {
  it('Shift_JISのcsvを、日付順の一覧にする', () => {
    assert.deepEqual(parseHolidays(csv('2028/1/1', '2027/11/23')), [
      { date: '2027-11-23', name: '元日' },
      { date: '2028-01-01', name: '元日' },
    ])
    for (const broken of [csv(), csv('2026/1/1'), csv('2028/1/1', 'x'), Buffer.from('<html>')]) {
      assert.throws(() => parseHolidays(broken))
    }
  })

  it('1週間は同じ一覧を使い、取得できなければ前のものか控えを使う', async () => {
    let now = 0
    let requests = 0
    let respond = async (): Promise<Uint8Array> => Promise.reject(new Error('timeout'))
    const errors: string[] = []
    const http = {
      get: async () => {
        requests += 1
        return { data: await respond() }
      },
    } as unknown as AxiosInstance
    const calendar = new CabinetOfficeHolidayCalendar(
      http,
      { info: () => undefined, error: (message) => errors.push(message) },
      () => now
    )

    assert.equal(await calendar.getHolidays(), BUNDLED_HOLIDAYS)
    assert.equal(await calendar.getHolidays(), BUNDLED_HOLIDAYS)
    assert.deepEqual([requests, errors.length], [1, 1])

    now += DAY / 24
    respond = async () => csv('2028/1/1')
    const fetched = [{ date: '2028-01-01', name: '元日' }]
    const answers = await Promise.all([calendar.getHolidays(), calendar.getHolidays()])
    assert.deepEqual(answers, [fetched, fetched])
    assert.equal(requests, 2)

    now += 7 * DAY
    respond = async () => csv('2020/1/1')
    assert.deepEqual(await calendar.getHolidays(), fetched)
    assert.deepEqual([requests, errors.length], [3, 2])
  })

  it('控えは日付順で、重なりがない', () => {
    const dates = BUNDLED_HOLIDAYS.map(({ date }) => date)
    assert.deepEqual(dates, [...new Set(dates)].sort())
    assert.ok(BUNDLED_HOLIDAYS.every(({ name }) => name !== ''))
  })
})
