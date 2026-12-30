import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { RepeatRule } from '@/core/state.js'
import { formatRepeat, nextOccurrence } from '@/features/reminder/repeat.js'
import { formatReminderTime, readReminderRequest } from '@/features/reminder/time.js'

const NOW = new Date('2026-12-30T20:00:00')

function read(text: string): string {
  const { reading, content } = readReminderRequest(text, NOW)
  if (reading.status === 'unclear') return `? ${reading.hint.split('\n')[0]}`
  assert.equal(reading.status, 'repeat', text)
  return `${formatRepeat(reading as never)}|${content}`
}

const UNREADABLE = '? くり返す日が読み取れませんでした…'

describe('くり返しの日時', () => {
  it('毎日、平日、毎週、毎月を読む', () => {
    const cases: Array<[text: string, expected: string]> = [
      ['毎週月曜の8時 ゴミ出し', '毎週月曜 08:00|ゴミ出し'],
      ['毎週月曜日 8:30!!!ゴミ出し', '毎週月曜 08:30|ゴミ出し'],
      ['毎週月曜と木曜の8時 ゴミ出し', '毎週月・木曜 08:00|ゴミ出し'],
      ['毎週木・月 朝7時半に資源ゴミ', '毎週月・木曜 07:30|資源ゴミ'],
      ['毎週月水金の夜9時 運動', '毎週月・水・金曜 21:00|運動'],
      ['毎週土日の10時', '毎週日・土曜 10:00|'],
      ['毎週月曜日曜の8時', '毎週日・月曜 08:00|'],
      ['毎週日曜日の8時', '毎週日曜 08:00|'],
      ['毎週月曜 火の元を確認', '毎週月曜 09:00|火の元を確認'],
      ['毎週月曜 日記を書く', '毎週月曜 09:00|日記を書く'],
      ['毎週月曜 火曜日の準備', '毎週月曜 09:00|火曜日の準備'],
      ['毎日７時 薬', '毎日 07:00|薬'],
      ['毎日の19:30に教えて 日記', '毎日 19:30|日記'],
      ['毎朝7時に薬を飲む', '毎日 07:00|薬を飲む'],
      ['毎朝 朝7時 薬', '毎日 07:00|薬'],
      ['毎日8時 豆腐だけ買う', '毎日 08:00|豆腐だけ買う'],
      ['毎日8時 とうふを買う', '毎日 08:00|とうふを買う'],
      ['毎晩夜11時 薬', '毎日 23:00|薬'],
      ['毎晩の夜10時 薬', '毎日 22:00|薬'],
      ['毎晩午後9時に教えて 薬', '毎日 21:00|薬'],
      ['毎朝早朝5時 薬', '毎日 05:00|薬'],
      ['毎週月曜の9時 週末の休み申請', '毎週月曜 09:00|週末の休み申請'],
      ['毎週金曜の18時 土日の休みの予定', '毎週金曜 18:00|土日の休みの予定'],
      ['毎週金曜 水曜休みの店に電話', '毎週金曜 09:00|水曜休みの店に電話'],
      ['毎朝 薬', '毎日 07:00|薬'],
      ['毎晩10時', '毎日 22:00|'],
      ['毎晩12時', '毎日 00:00|'],
      ['毎日24時', '毎日 00:00|'],
      ['平日の朝6時 起きる', '平日 06:00|起きる'],
      ['平日 12:00 弁当', '平日 12:00|弁当'],
      ['毎月10日の9時 家賃', '毎月10日 09:00|家賃'],
      ['毎月二十五日 給料日', '毎月25日 09:00|給料日'],
      ['毎月30日 9時', '毎月30日(ない月は末日) 09:00|'],
      ['毎月31日 9時', '毎月末 09:00|'],
      ['毎月末の18時 家計簿', '毎月末 18:00|家計簿'],
      ['毎月月末 家計簿', '毎月末 09:00|家計簿'],
    ]
    for (const [text, expected] of cases) assert.equal(read(text), expected, text)
  })

  it('確かに読めないものは、別の日時にしない', () => {
    const cases: Array<[text: string, expected: string]> = [
      ['毎日3時', '? 3時が午前か午後か分かりませんでした…'],
      ['毎週月曜の30時', '? 時刻が分かりませんでした…'],
      ['毎週月曜の25時', '? 日付が変わるころなので、どちらの日か分かりませんでした…'],
      ['毎月32日', '? その日付はカレンダーにありません…'],
      ['毎月0日', '? その日付はカレンダーにありません…'],
      ['毎週', UNREADABLE],
      ['毎週8時', UNREADABLE],
      ['毎時', UNREADABLE],
      ['毎年1月1日', UNREADABLE],
      ['隔週月曜 8時', UNREADABLE],
      ['毎週月曜 8時と20時 薬', UNREADABLE],
      ['毎日8時まで 薬', UNREADABLE],
      ['毎週月曜 薬 8時', UNREADABLE],
      ['毎朝晩の8時 薬', UNREADABLE],
      ['毎朝晩 薬', UNREADABLE],
      ['毎朝 夕方 水やり', UNREADABLE],
      ['毎日8時 平日のみ', UNREADABLE],
      ['毎日8時 (月曜は除く) 薬', UNREADABLE],
      ['毎日8時 薬 土日以外', UNREADABLE],
      ['毎日8時 土日は不要', UNREADABLE],
      ['毎日8時 土日は除いてください', UNREADABLE],
      ['毎日8時 薬 平日のみで', UNREADABLE],
      ['毎日8時 平日だけお願いします', UNREADABLE],
      ['毎日8時 平日のみにして', UNREADABLE],
      ['毎日8時 月曜は休みで', UNREADABLE],
      ['毎日8時 日曜はなしにして', UNREADABLE],
      ['毎日8時 日曜は休みます', UNREADABLE],
      ['毎日8時 土日抜きで', UNREADABLE],
      ['毎日8時 土日以外に', UNREADABLE],
      ['毎日8時 土日以外の日に薬', UNREADABLE],
      ['毎日8時 「平日のみ」', UNREADABLE],
      ['毎日8時 土日はお休みします', UNREADABLE],
      ['毎日8時 土日は飛ばしてね', UNREADABLE],
      ['毎日8時 薬、日曜はお休み', UNREADABLE],
      ['毎日8時 水曜日は抜かして', UNREADABLE],
      ['毎週月曜の8時 と 木曜の8時 ゴミ', UNREADABLE],
      ['毎週月曜の8時 会議!!!ゴミ出し', UNREADABLE],
    ]
    for (const [text, expected] of cases) assert.equal(read(text), expected, text)
  })

  it('次の日時は、今より後の最初の日。ない日は、その月の最後の日にする', () => {
    const next = (rule: RepeatRule, after: string, hour = 8) =>
      formatReminderTime(nextOccurrence({ rule, hour, minute: 0 }, new Date(after)))
    const monday = { weekdays: [1] }
    assert.equal(next(monday, '2027-01-04T07:59:59'), '2027-01-04(月) 08:00')
    assert.equal(next(monday, '2027-01-04T08:00:00'), '2027-01-11(月) 08:00')
    assert.equal(next({ weekdays: [1, 2, 3, 4, 5] }, '2027-01-01T08:00:00'), '2027-01-04(月) 08:00')
    assert.equal(
      next({ weekdays: [0, 1, 2, 3, 4, 5, 6] }, '2026-12-31T23:00:00', 0),
      '2027-01-01(金) 00:00'
    )
    assert.equal(next({ monthDay: 10 }, '2026-12-30T20:00:00'), '2027-01-10(日) 08:00')
    for (const [after, expected] of [
      ['2027-01-31T07:00:00', '2027-01-31(日) 08:00'],
      ['2027-01-31T08:00:00', '2027-02-28(日) 08:00'],
      ['2027-02-28T08:00:00', '2027-03-31(水) 08:00'],
      ['2027-03-31T08:00:00', '2027-04-30(金) 08:00'],
      ['2028-02-01T08:00:00', '2028-02-29(火) 08:00'],
    ] as const) {
      assert.equal(next({ monthDay: 31 }, after), expected)
    }
    assert.equal(next({ monthDay: 30 }, '2027-02-28T08:00:00'), '2027-03-30(火) 08:00')
  })
})
