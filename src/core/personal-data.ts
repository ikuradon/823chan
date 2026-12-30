import type { CommandContext } from '@/core/command.js'

/**
 * 利用者ごとの記録の1種類。新しく記録を持つ機能は、これを1つ用意してregistryに加えると、
 * 「わたしのデータ」と「わたしを忘れて」の対象になる。
 */
export interface PersonalDataSource {
  /** 「許可証」のような種類の名前。 */
  labels: readonly string[]
  /** 消す前に伝えること。 */
  notice?: string
  /** 種類と数だけを答える。中身は答えない。 */
  describe(context: CommandContext): Promise<readonly string[]>
  /** stateの中の記録を消し、元に戻す関数を返す。保存は呼んだ側で行う。 */
  eraseState?(context: CommandContext): () => void
  /** stateの外の記録を消す。 */
  eraseExternal?(context: CommandContext): Promise<void>
}
