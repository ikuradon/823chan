import { fromUnixTime, getHours, subDays } from 'date-fns'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import { toHalfWidth, withoutCalls, withoutPeople } from '@/core/note-text.js'
import type { PersonalDataSource } from '@/core/personal-data.js'
import { randomInteger, randomItem } from '@/core/random.js'
import { INFO_COOLDOWN_SECONDS, UNKNOWN_COMMAND_COOLDOWN_SECONDS } from '@/core/state.js'
import { REACTION_TEMPLATES } from '@/data/reactions.js'
import type { BlockHeightProvider, ReactionProvider } from '@/ports/external-services.js'

export interface BasicCommandDependencies {
  blockHeight: BlockHeightProvider
  reactions: ReactionProvider
}

export function createBasicCommands(dependencies: BasicCommandDependencies): CommandDefinition[] {
  return [
    defineCommand({
      name: 'ping',
      help: {
        group: 'あそぶ',
        usage: 'ping|count|カウント|loginbonus|ログボ|ろぐぼ',
        description: 'お返事、呼び出した回数、ログインボーナスです！',
      },
      match: regexMatch(/\bping\b/i),
      handle: async (context) => {
        await context.reply('pong!')
        return 'handled'
      },
    }),
    defineCommand({
      name: 'dice-multi',
      help: {
        group: 'あそぶ',
        usage: 'dice [ダイスの数]d[面の数]',
        description: '指定したさいころを振ります！',
      },
      match(content) {
        const match = content.match(/\bdice\s(\d+)d(\d+)\b/i)
        return match === null
          ? null
          : {
              count: Number(match[1]),
              sides: Number(match[2]),
            }
      },
      handle: async (context, match) => {
        if (match.count < 1 || match.count > 100 || match.sides < 1 || match.sides > 10_000) {
          await context.reply('数えられない…')
          return 'handled'
        }

        const rolls = Array.from({ length: match.count }, () =>
          randomInteger(context.random, 1, match.sides)
        )
        const total = rolls.reduce((sum, roll) => sum + roll, 0)
        await context.reply(`${rolls.join('+')} = ${total} が出ました`)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'dice-single',
      runWhenAlreadyHandled: false,
      match: regexMatch(/\bdice\b/i),
      handle: async (context) => {
        await context.reply(`${randomInteger(context.random, 1, 6)}が出ました`)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'reaction',
      help: {
        group: 'あそぶ',
        usage: 'fav|ふぁぼ|ファボ|祝福|星',
        description: 'リアクションを送信します！',
      },
      match: regexMatch(/(\bfav\b|ふぁぼ|ファボ|祝福|星)/i),
      handle: async (context) => {
        const reaction = dependencies.reactions.randomEmoji()
        const message = randomItem(context.random, REACTION_TEMPLATES).replace('Z', reaction)
        await context.reply(message)
        await context.react(reaction)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'count',
      match: regexMatch(/(\bcount\b|カウント)/i),
      handle: async (context) => {
        context.user.counter += 1
        await context.reply(`${context.user.counter}回目です`)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'login-bonus',
      match: regexMatch(/(\bloginbonus\b|ログインボーナス|ログボ|ろぐぼ)/i),
      handle: async (context) => {
        let message: string
        if (context.event.created_at >= context.clock.unixTime() + 10) {
          message = '未来からログインしないで！'
        } else if (context.user.loginBonus === undefined) {
          context.user.loginBonus = {
            lastLoginTime: context.event.created_at,
            consecutiveLoginCount: 1,
            totalLoginCount: 1,
          }
          message = 'はじめまして！\n最初のログインです'
        } else {
          const loginBonus = context.user.loginBonus
          const lastLoginTime = fromUnixTime(loginBonus.lastLoginTime)
          const currentDay = startOfLocalDay(context.clock.now())
          const yesterday = subDays(currentDay, 1)

          if (lastLoginTime < currentDay) {
            if (lastLoginTime < yesterday) {
              loginBonus.consecutiveLoginCount = 0
            }
            loginBonus.totalLoginCount += 1
            loginBonus.consecutiveLoginCount += 1
            loginBonus.lastLoginTime = context.event.created_at
            message =
              `${greetingMessage(context.clock.now())}\n` +
              `あなたの合計ログイン回数は${loginBonus.totalLoginCount}回です。\n` +
              `あなたの連続ログイン回数は${loginBonus.consecutiveLoginCount}回です。`
          } else {
            message =
              '今日はもうログイン済みです。\n' +
              `あなたの合計ログイン回数は${loginBonus.totalLoginCount}回です。\n` +
              `あなたの連続ログイン回数は${loginBonus.consecutiveLoginCount}回です。`
          }
        }

        await context.reply(message)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'unix-time',
      help: {
        group: 'しらべる',
        usage: 'unixtime [数]|blocktime',
        description: 'UnixTimeやブロックタイムです！ 例: unixtime 1798636800',
      },
      match(content) {
        const text = withoutPeople(toHalfWidth(content))
        const keyword = /\bunixtime\b/i.exec(text)
        return keyword === null
          ? null
          : { value: readNumber(text.slice(keyword.index + keyword[0].length)) }
      },
      handle: async (context, { value }) => {
        await context.reply(
          value === undefined
            ? `現在は${context.clock.unixTime() + 1}です。`
            : value === null
              ? '数を読み取れませんでした…\n「unixtime 1798636800」のように書いてください！'
              : describeUnixTime(value)
        )
        return 'handled'
      },
    }),
    defineCommand({
      name: 'block-height',
      match: regexMatch(/\bblocktime\b/i),
      handle: async (context) => {
        try {
          const height = await dependencies.blockHeight.getBlockHeight()
          await context.reply(`現在のblocktimeは${height}です。`)
        } catch {
          await context.reply('取得に失敗しました…')
        }
        return 'handled'
      },
    }),
  ]
}

/**
 * 「unixtime」に続く数。同じ行に数でない言葉があればnull、何もなければundefined。
 * 「1,798」や「12:30」は、途中までを数として読まない。
 */
function readNumber(following: string): string | null | undefined {
  const number = /^\s+(-?\d+)(?=$|\s|[、。,.!?:;…」)](?!\d))/.exec(following)?.[1]
  if (number !== undefined) return number
  const line = /^[^\n]*/.exec(following)![0]
  return /^\s/.test(line) && /^[\p{P}\p{S}]*[\p{L}\p{N}]/u.test(withoutCalls(line))
    ? null
    : undefined
}

/** これ以上の数は、秒なら5138年より先なので、ミリ秒として読む。 */
const MILLISECONDS_FROM = 1e11
const japanTime = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  calendar: 'gregory',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
})

function describeUnixTime(value: string): string {
  const number = Number(value)
  const isMilliseconds = Math.abs(number) >= MILLISECONDS_FROM
  const date = new Date(isMilliseconds ? number : number * 1_000)
  // 4桁の年で書ける範囲
  if (!(date.getTime() >= -62_135_629_200_000 && date.getTime() < 253_402_268_400_000)) {
    return 'その数は日時にできませんでした…\n秒かミリ秒のUnixTimeを書いてください！'
  }
  const parts = Object.fromEntries(
    japanTime.formatToParts(date).map(({ type, value: text }) => [type, text])
  )
  return (
    `${number}は ${parts.year}-${parts.month}-${parts.day}(${parts.weekday}) ` +
    `${parts.hour}:${parts.minute}:${parts.second} (日本時間)です！` +
    (isMilliseconds ? '\nミリ秒として読みました！' : '')
  )
}

export const basicPersonalData: PersonalDataSource = {
  labels: ['カウント', 'ログボ'],
  describe: async ({ clock, user }) => [
    ...(user.counter === 0 ? [] : [`カウント ${user.counter}回`]),
    ...(user.loginBonus === undefined ? [] : [`ログボ ${user.loginBonus.totalLoginCount}日`]),
    ...(clock.unixTime() - user.infoTimer < INFO_COOLDOWN_SECONDS ||
    clock.unixTime() - user.failedTimer < UNKNOWN_COMMAND_COOLDOWN_SECONDS
      ? ['待ち時間の記録']
      : []),
  ],
  // 待ち時間は10分で記録から消えるので、そのままにする
  state: {
    holders: ({ users }) => users.keys(),
    erase: ({ user }) => {
      const { counter, loginBonus } = user
      user.counter = 0
      delete user.loginBonus
      return () => {
        user.counter = counter
        if (loginBonus !== undefined) user.loginBonus = loginBonus
      }
    },
  },
}

export function greetingMessage(date: Date): string {
  const hour = getHours(date)
  if (hour >= 4 && hour < 11) {
    return 'おはようございます！'
  }
  if (hour >= 11 && hour < 17) {
    return 'こんにちは！'
  }
  return 'こんばんは！'
}

function startOfLocalDay(date: Date): Date {
  const result = new Date(date)
  result.setHours(0, 0, 0, 0)
  return result
}

function regexMatch(pattern: RegExp): (content: string) => RegExpMatchArray | null {
  return (content) => content.match(pattern)
}
