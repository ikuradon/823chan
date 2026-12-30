import type { CommandContext } from '@/core/command.js'
import type { BotState, SystemState, UserState } from '@/core/state.js'

/** 記録を消す人と、その記録の置き場所。 */
export interface Person {
  pubkey: string
  system: SystemState
  user: UserState
}

/**
 * 利用者ごとの記録の1種類。新しく記録を持つ機能は、これを1つ用意してregistryに加えると、
 * 「わたしのデータ」と「わたしを忘れて」、控えから戻したあとの消し直しの対象になる。
 */
export interface PersonalDataSource {
  /** 「許可証」のような種類の名前。 */
  labels: readonly string[]
  /** 消す前に伝えること。 */
  notice?: string
  /** 種類と数だけを答える。中身は答えない。 */
  describe(context: CommandContext): Promise<readonly string[]>
  /** stateの中の記録。 */
  state?: {
    /** 記録のある人の公開鍵。重なってもよい。 */
    holders(state: BotState): Iterable<string>
    /** 消して、元に戻す関数を返す。保存は呼んだ側で行う。 */
    erase(person: Person): () => void
  }
  /** stateの外の記録。 */
  external?: {
    holders(): Promise<Iterable<string>>
    erase(pubkey: string): Promise<void>
  }
}

export interface ForgetOptions {
  saveState(): void
  onExternalError(error: unknown): void
  /** 片方だけを消すときに指定する。 */
  only?: 'state' | 'external'
}

/**
 * 1人分の記録を消し、消せずに残った種類の名前を返す。
 * 保存できなければ、stateを元に戻して例外を投げる。保存までは途中で待たない。
 */
export async function forgetPerson(
  sources: readonly PersonalDataSource[],
  person: Person,
  { saveState, onExternalError, only }: ForgetOptions
): Promise<string[]> {
  if (only !== 'external') {
    const undo = sources.flatMap(({ state }) => state?.erase(person) ?? [])
    try {
      saveState()
    } catch (error) {
      for (const restore of undo) restore()
      throw error
    }
  }

  const remaining: string[] = []
  if (only !== 'state') {
    for (const { external, labels } of sources) {
      try {
        await external?.erase(person.pubkey)
      } catch (error) {
        onExternalError(error)
        remaining.push(...labels)
      }
    }
  }
  return remaining
}
