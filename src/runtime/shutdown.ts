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
        const failures: Error[] = []
        const drainResult = await runCleanupStep(
          'jobs.stop',
          () => dependencies.jobs.stop(),
          failures
        )
        if (drainResult !== undefined && drainResult.timedOutJobNames.length > 0) {
          dependencies.logger.error('実行中のcron jobの終了待機がtimeoutしました', {
            jobNames: drainResult.timedOutJobNames,
          })
        }
        await runCleanupStep('memoryStore.save', saveState, failures)
        await runCleanupStep('relay.close', () => dependencies.relay.close(), failures)
        if (dependencies.keyValueStore !== undefined) {
          await runCleanupStep(
            'keyValueStore.close',
            () => dependencies.keyValueStore?.close(),
            failures
          )
        }
        if (dependencies.memoryStore.close !== undefined) {
          await runCleanupStep(
            'memoryStore.close',
            () => dependencies.memoryStore.close?.(),
            failures
          )
        }
        if (failures.length > 0) {
          throw new AggregateError(failures, 'Botの終了処理に失敗しました')
        }
      })()
      return shutdownPromise
    },
  }
}

async function runCleanupStep<T>(
  step: string,
  action: () => T | Promise<T>,
  failures: Error[]
): Promise<T | undefined> {
  try {
    return await action()
  } catch (cause) {
    failures.push(new Error(`cleanup step (${step}) に失敗しました`, { cause }))
    return undefined
  }
}
