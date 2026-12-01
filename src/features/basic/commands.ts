import { fromUnixTime, getHours, subDays } from 'date-fns'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import { randomInteger, randomItem } from '@/core/random.js'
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
      help: { usage: 'ping', description: 'pong!と返信します！' },
      match: regexMatch(/\bping\b/i),
      handle: async (context) => {
        await context.reply('pong!')
        return 'handled'
      },
    }),
    defineCommand({
      name: 'dice-multi',
      help: {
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
      help: {
        usage: 'count|カウント',
        description: 'カウントを呼び出した回数を表示します！',
      },
      match: regexMatch(/(\bcount\b|カウント)/i),
      handle: async (context) => {
        context.user.counter += 1
        await context.reply(`${context.user.counter}回目です`)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'login-bonus',
      help: {
        usage: 'loginbonus|ログインボーナス|ログボ|ろぐぼ',
        description: 'ログインボーナスです！',
      },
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
      help: { usage: 'unixtime', description: '現在のUnixTimeを表示します！' },
      match: regexMatch(/\bunixtime\b/i),
      handle: async (context) => {
        await context.reply(`現在は${context.clock.unixTime() + 1}です。`)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'block-height',
      help: {
        usage: 'blocktime',
        description: '現在のブロックタイムを表示します！',
      },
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
