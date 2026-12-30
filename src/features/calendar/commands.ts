import { differenceInCalendarDays, format, parseISO } from 'date-fns'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import { requestText } from '@/core/note-text.js'
import type { Holiday, HolidayCalendar } from '@/ports/external-services.js'

const NAMES = [
  '元日',
  '成人の日',
  '建国記念の日',
  '天皇誕生日',
  '春分の日',
  '昭和の日',
  '憲法記念日',
  'みどりの日',
  'こどもの日',
  '海の日',
  '山の日',
  '敬老の日',
  '秋分の日',
  'スポーツの日',
  '文化の日',
  '勤労感謝の日',
]
const ALIASES: Readonly<Record<string, string>> = {
  元旦: '元日',
  お正月: '元日',
  正月: '元日',
  子どもの日: 'こどもの日',
  子供の日: 'こどもの日',
}
const GOLDEN_WEEK = 'GW'
const NEXT = '次の祝日'
const ASK_NEXT = /^(?:次|つぎ)の祝日(?:は|って)?(?:いつ|何日|なに|何)?(?:ですか)?[\s。!！?？]*$/
const ASK_DAYS = new RegExp(
  `^((?:次|つぎ)の祝日|GW|ＧＷ|ゴールデンウ[ィイ]ーク|${[...NAMES, ...Object.keys(ALIASES)].join('|')})` +
    'まで(?:は|って)?(?:あと|後)?(?:何日|なん日|なんにち)(?:ですか|かな)?[\\s。!！?？]*$',
  'i'
)

export function createCalendarCommands(calendar: HolidayCalendar): CommandDefinition[] {
  return [
    defineCommand({
      name: 'holiday',
      help: {
        group: 'リマインダと暦',
        usage: '次の祝日|<祝日>まであと何日',
        description: '祝日までの日数を数えます！ 例: GWまであと何日',
      },
      match: readTarget,
      handle: async (context, target) => {
        await context.reply(
          holidayMessage(target, await calendar.getHolidays(), context.clock.now())
        )
        return 'handled'
      },
    }),
  ]
}

function readTarget(content: string): string | null {
  const request = requestText(content)
  if (ASK_NEXT.test(request)) return NEXT
  const name = ASK_DAYS.exec(request)?.[1]
  if (name === undefined) return null
  if (/祝日$/.test(name)) return NEXT
  return /^(?:GW|ＧＷ|ゴールデン)/i.test(name) ? GOLDEN_WEEK : (ALIASES[name] ?? name)
}

export function holidayMessage(target: string, holidays: readonly Holiday[], now: Date): string {
  const today = format(now, 'yyyy-MM-dd')
  const current = holidays.find(({ date }) => date === today)
  if (target === GOLDEN_WEEK) {
    const inGoldenWeek = holidays.some(
      ({ date }) =>
        date.slice(0, 4) === today.slice(0, 4) &&
        /^\d{4}-05-0[3-6]$/.test(date) &&
        `${date.slice(0, 4)}-04-29` <= today &&
        today <= date
    )
    if (inGoldenWeek) return 'いまがGWです！'
    const start = holidays.find(({ date }) => date > today && date.endsWith('-04-29'))
    return start === undefined
      ? unknown(holidays)
      : `GWは ${formatDay(start.date)} からです！\nあと${daysUntil(start.date, now)}日です (内閣府の一覧より)`
  }
  if (target !== NEXT && current?.name === target) {
    return `今日が${target}です！`
  }
  const next = holidays.find(
    ({ date, name }) => date > today && (target === NEXT || name === target)
  )
  const greeting =
    target === NEXT && current !== undefined ? `今日は${displayName(current.name)}です！\n` : ''
  if (next === undefined) {
    return greeting + unknown(holidays)
  }
  return (
    `${greeting}${target === NEXT ? '次の祝日' : target}は ${formatDay(next.date)}` +
    `${target === NEXT ? ` ${displayName(next.name)}` : ''}です！\n` +
    `あと${daysUntil(next.date, now)}日です (内閣府の一覧より)`
  )
}

/** 一覧では、振替休日と、祝日にはさまれた休日が「休日」になっている。 */
function displayName(name: string): string {
  return name === '休日' ? '休日(振替休日など)' : name
}

function unknown(holidays: readonly Holiday[]): string {
  const year = Number(holidays.at(-1)?.date.slice(0, 4))
  return `${year + 1}年からの祝日は、まだ分かりません…\n内閣府の一覧に載っているのは${year}年までです！`
}

function daysUntil(date: string, now: Date): number {
  return differenceInCalendarDays(parseISO(date), now)
}

function formatDay(date: string): string {
  const day = parseISO(date)
  return `${format(day, 'yyyy年M月d日')}(${'日月火水木金土'[day.getDay()]})`
}
