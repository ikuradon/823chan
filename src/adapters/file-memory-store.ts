import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  type BotState,
  createDefaultSystemState,
  normalizeSystemState,
  normalizeUserState,
} from '@/core/state.js'
import type { MemoryStore } from '@/ports/memory-store.js'

export class FileMemoryStore implements MemoryStore {
  constructor(private readonly filePath: string) {}

  load(): BotState {
    if (!fs.existsSync(this.filePath)) {
      const emptyState = {
        system: createDefaultSystemState(),
        users: new Map(),
      }
      this.save(emptyState)
      return emptyState
    }

    return parseLegacyMemory(fs.readFileSync(this.filePath, 'utf8'))
  }

  save(state: BotState): void {
    const directory = path.dirname(this.filePath)
    fs.mkdirSync(directory, { recursive: true })

    const serialized = JSON.stringify([['_', state.system], ...state.users.entries()])
    const temporaryPath = `${this.filePath}.${process.pid}.tmp`

    try {
      fs.writeFileSync(temporaryPath, serialized)
      fs.renameSync(temporaryPath, this.filePath)
    } catch (error) {
      if (fs.existsSync(temporaryPath)) {
        fs.unlinkSync(temporaryPath)
      }
      throw error
    }
  }
}

/** 旧JSON（`[key, value][]` 形式）を読み取る。副作用はない。 */
export function parseLegacyMemory(text: string): BotState {
  const raw: unknown = JSON.parse(text)
  if (!Array.isArray(raw)) {
    throw new Error('memory fileのrootはentry配列である必要があります')
  }

  let system = createDefaultSystemState()
  const users = new Map<string, ReturnType<typeof normalizeUserState>>()

  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new Error('memory fileに不正なentryがあります')
    }

    const [key, value] = entry
    if (key === '_') {
      system = normalizeSystemState(value)
    } else {
      users.set(key, normalizeUserState(value))
    }
  }

  return { system, users }
}
