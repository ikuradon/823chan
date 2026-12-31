import { defineCommand, type CommandDefinition } from '@/core/command.js'
import { requestText } from '@/core/note-text.js'
import { forgetPerson, type PersonalDataSource } from '@/core/personal-data.js'
import type { ForgottenList } from '@/ports/forgotten-list.js'
import type { Logger } from '@/ports/logger.js'

const SELF = '(?:わたし|私|あたし|ぼく|僕|おれ|俺|自分)'
const SHOW = new RegExp(`^${SELF}のデータ(?:を?(?:見せて|みせて|教えて|おしえて))?[\\s。!！?？]*$`)
const FORGET = new RegExp(`^${SELF}(?:のこと)?を忘れて(?:[\\s、,。!！]*(はい))?[\\s。!！]*$`)

export interface PersonalDataDependencies {
  /** 消す順に並べる。 */
  sources: readonly PersonalDataSource[]
  logger: Logger
  /** 頼んだ人の名簿。控えから戻したあとに、もう一度消すために使う。 */
  forgottenList?: ForgottenList
  /** 暗号化した控えを残す日数。控えをとっていなければundefined。 */
  backupKeptDays?: number
}

/** 聞いた本人の分だけを扱う。ほかの人を指す書き方はない。 */
export function createPersonalDataCommands({
  sources,
  logger,
  forgottenList,
  backupKeptDays,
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

        const { pubkey } = context.event
        const requestedAt = context.clock.unixTime()
        let remaining: string[]
        try {
          // 名簿への記録から保存までは、途中で待たない。保存の時刻で、消す前の控えかどうかを見分ける
          forgottenList?.append(pubkey, requestedAt)
          remaining = await forgetPerson(
            sources,
            { pubkey, system: context.system, user: context.user },
            {
              saveState: () => context.saveState(),
              onExternalError: (error) => logger.error('利用者の記録を消せませんでした', error),
            }
          )
        } catch (error) {
          logger.error('利用者の記録を消せませんでした', error)
          await context.reply(
            'うまく消せませんでした…\nまだ何も消えていません。少し待ってから、もう一度送ってください！'
          )
          return 'handled'
        }

        // Redisの設定がなければ、そこに記録が残っていても分からないので、終えたとは書かない
        if (remaining.length === 0 && sources.some(({ external }) => external !== undefined)) {
          try {
            forgottenList?.appendErased(pubkey, requestedAt, context.clock.unixTime())
          } catch (error) {
            // 記録はもう消えている。終えたことが残らなければ、戻したあとに念のためもう一度消すだけ
            logger.error('消し終えたことを名簿に書けませんでした', error)
          }
        }
        const erased = labels.filter((label) => !remaining.includes(label))
        await context.reply(
          remaining.length === 0
            ? [
                '全部消しました！またね👋',
                '公開された投稿と、動作の記録(log)は残ります。',
                ...(backupKeptDays === undefined
                  ? []
                  : [
                      `修理のための暗号化した控えには最長${backupKeptDays}日残ることがあり、そのあと消えます。`,
                    ]),
              ].join('\n')
            : `${erased.join('、')}は消しました。\n` +
                `${remaining.join('と')}は、いま消せませんでした…\n` +
                '少し待ってから、もう一度「わたしを忘れて はい」と送ってください！'
        )
        return 'handled'
      },
    }),
  ]
}
