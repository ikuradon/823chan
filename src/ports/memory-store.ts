import type { BotState } from '@/core/state.js'

export interface MemoryStore {
  load(): BotState
  save(state: BotState): void
}
