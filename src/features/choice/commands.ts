import { defineCommand, type CommandDefinition } from '@/core/command.js'
import { containsSecretKey, requestText, SECRET_KEY_WARNING } from '@/core/note-text.js'
import { toPlainText } from '@/core/plain-text.js'
import { randomInteger, randomItem, type RandomSource } from '@/core/random.js'

const MAX_OPTIONS = 20
const MAX_OPTION_LENGTH = 30
const PARTICLE = /^(?:が|は|を|に|で|も|の|ね|よ|です|ます|でした)$/

export function createChoiceCommands(): CommandDefinition[] {
  return [
    defineCommand({
      name: 'choose',
      help: {
        group: 'あそぶ',
        usage: '(選んで|順番) <候補> <候補>…',
        description: '1つ選んだり、順番を決めたりします！ 例: 選んで ラーメン カレー',
      },
      match: (content) => readOptions(content, /^(?:選んで|えらんで)[\s、,：:]+/),
      handle: async (context, options) => {
        await context.reply(
          problemWith(context.event.content, options) ??
            `${randomItem(context.random, options)}がいいと思います！`
        )
        return 'handled'
      },
    }),
    defineCommand({
      name: 'order',
      match: (content) => readOptions(content, /^(?:順番|じゅんばん)[\s、,：:]+/),
      handle: async (context, options) => {
        await context.reply(
          problemWith(context.event.content, options) ??
            `${shuffle(context.random, options).join(' → ')} です！`
        )
        return 'handled'
      },
    }),
  ]
}

/** 投稿の先頭に合言葉があり、候補が2つ以上書いてあるときだけ読む。 */
function readOptions(content: string, keyword: RegExp): string[] | null {
  const request = requestText(content)
  const match = keyword.exec(request)
  if (match === null) return null
  const written = request
    .slice(match[0].length)
    .split(/[\s、,，]+/)
    // 「ラーメン か カレー」
    .filter((option) => !/^(?:か|と|or)?$/i.test(option))
  // 「順番 が 大事」のような文
  if (written.length < 2 || written.some((option) => PARTICLE.test(option))) return null
  // linkなどを除いて残った候補を数える。多すぎるときは断るので、それ以上は整えない
  const options: string[] = []
  for (const option of written) {
    const text = toPlainText(option, MAX_OPTION_LENGTH)
    if (text !== '') options.push(text)
    if (options.length > MAX_OPTIONS) break
  }
  return options
}

function problemWith(content: string, options: readonly string[]): string | undefined {
  if (containsSecretKey(content)) return SECRET_KEY_WARNING
  if (options.length > MAX_OPTIONS) return `候補は${MAX_OPTIONS}個までです…`
  if (options.length < 2) return '候補を2つ以上書いてください！\n例: 選んで ラーメン カレー'
  return undefined
}

function shuffle(random: RandomSource, options: readonly string[]): string[] {
  const result = [...options]
  for (let last = result.length - 1; last > 0; last -= 1) {
    const other = randomInteger(random, 0, last)
    ;[result[last], result[other]] = [result[other]!, result[last]!]
  }
  return result
}
