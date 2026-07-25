import type { BotState } from '@/core/state.js'
import type { KeyValueStore } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'
import type { MemoryStore } from '@/ports/memory-store.js'
import type { RelayClient } from '@/ports/relay-client.js'
import type { RegisteredJobs } from '@/runtime/jobs.js'

export interface ShutdownDependencies {
  state: BotState
  memoryStore: MemoryStore
  relay: RelayClient
  jobs: RegisteredJobs
  keyValueStore?: KeyValueStore
  logger: Logger
}

export interface ShutdownController {
  shutdown(reason: string): Promise<void>
  saveState(): void
}

export function createShutdownController(dependencies: ShutdownDependencies): ShutdownController {
  let saved = false
  let shutdownPromise: Promise<void> | undefined

  const saveState = () => {
    if (saved) {
      return
    }
    dependencies.memoryStore.save(dependencies.state)
    saved = true
  }

  return {
    saveState,
    shutdown(reason) {
      shutdownPromise ??= (async () => {
        dependencies.logger.info(`Botを終了します: ${reason}`)
        dependencies.jobs.stop()
        saveState()
        dependencies.relay.close()
        await dependencies.keyValueStore?.close()
      })()
      return shutdownPromise
    },
  }
}
