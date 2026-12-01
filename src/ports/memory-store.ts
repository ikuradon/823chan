import type { BotState } from '@/core/state.js'

export interface MemoryStore {
  load(): BotState
  save(state: BotState): void
  /** 終了時に呼ぶ。接続などを持たない実装は省略できる。 */
  close?(): void
}
