import { defineCommand, type CommandDefinition } from '@/core/command.js'
import { requestText } from '@/core/note-text.js'
import type { PersonalDataSource } from '@/core/personal-data.js'
import type { Logger } from '@/ports/logger.js'

const SELF = '(?:わたし|私|あたし|ぼく|僕|おれ|俺|自分)'
const SHOW = new RegExp(`^${SELF}のデータ(?:を?(?:見せて|みせて|教えて|おしえて))?[\\s。!！?？]*$`)
const FORGET = new RegExp(`^${SELF}(?:のこと)?を忘れて(?:[\\s、,。!！]*(はい))?[\\s。!！]*$`)

export interface PersonalDataDependencies {
  /** 消す順に並べる。 */
  sources: readonly PersonalDataSource[]
  logger: Logger
}

/** 聞いた本人の分だけを扱う。ほかの人を指す書き方はない。 */
export function createPersonalDataCommands({
  sources,
  logger,
}: PersonalDataDependencies): CommandDefinition[] {
  return [
    defineCommand({
      name: 'personal-data',
      help: {
        group: 'あなたの設定と記録',
        usage: 'わたしのデータ|わたしを忘れて',
        description: '覚えていることの種類と数を答えたり、消したりします！',
      },
      match: (content) => SHOW.exec(requestText(content)),
      handle: async (context) => {
        const known: string[] = []
        const unreadable: string[] = []
        for (const source of sources) {
          try {
            known.push(...(await source.describe(context)))
          } catch (error) {
            logger.error('利用者の記録を確認できませんでした', error)
            unreadable.push(...source.labels)
          }
        }
        const lines = [
          known.length > 0
            ? `あなたについて覚えているのは、${known.join('、')}です！`
            : unreadable.length === 0
              ? 'あなたについて覚えていることはありません！'
              : 'ほかに覚えていることはありません！',
          ...(known.length > 0 ? ['消すときは「わたしを忘れて」と送ってください！'] : []),
        ]
        if (unreadable.length > 0) {
          const note = `${unreadable.join('と')}は、いま確認できませんでした…`
          if (known.length > 0) lines.splice(1, 0, note)
          else lines.unshift(note)
        }
        await context.reply(lines.join('\n'))
        return 'handled'
      },
    }),
    defineCommand({
      name: 'forget-me',
      match(content) {
        const match = FORGET.exec(requestText(content))
        return match === null ? null : { confirmed: match[1] !== undefined }
      },
      handle: async (context, { confirmed }) => {
        const labels = sources.flatMap((source) => source.labels)
        if (!confirmed) {
          await context.reply(
            [
              `あなたの${labels.join('、')}を全部消します！`,
              ...sources.flatMap(({ notice }) => notice ?? []),
              '公開された投稿、動作の記録(log)、10分で消える待ち時間の記録は残ります。',
              '元には戻せません！',
              'よければ「わたしを忘れて はい」と送ってください！',
            ].join('\n')
          )
          return 'handled'
        }

        const undo = sources.flatMap((source) => source.eraseState?.(context) ?? [])
        try {
          context.saveState()
        } catch (error) {
          for (const restore of undo) restore()
          logger.error('利用者の記録を消せませんでした', error)
          await context.reply(
            'うまく消せませんでした…\nまだ何も消えていません。少し待ってから、もう一度送ってください！'
          )
          return 'handled'
        }

        const remaining: string[] = []
        for (const source of sources) {
          try {
            await source.eraseExternal?.(context)
          } catch (error) {
            logger.error('利用者の記録を消せませんでした', error)
            remaining.push(...source.labels)
          }
        }
        const erased = labels.filter((label) => !remaining.includes(label))
        await context.reply(
          remaining.length === 0
            ? '全部消しました！またね👋\n公開された投稿と、動作の記録(log)は残ります。'
            : `${erased.join('、')}は消しました。\n` +
                `${remaining.join('と')}は、いま消せませんでした…\n` +
                '少し待ってから、もう一度「わたしを忘れて はい」と送ってください！'
        )
        return 'handled'
      },
    }),
  ]
}
