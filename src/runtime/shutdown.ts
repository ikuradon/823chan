import type { BotState } from '@/core/state.js'
import type { KeyValueStore } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'
import type { MemoryStore } from '@/ports/memory-store.js'
import type { RelayClient } from '@/ports/relay-client.js'
import type { RegisteredJobs } from '@/runtime/jobs.js'
import type { RegisteredSubscriptions } from '@/runtime/subscriptions.js'

export interface ShutdownDependencies {
  state: BotState
  memoryStore: MemoryStore
  relay: RelayClient
  subscriptions: RegisteredSubscriptions
  jobs: RegisteredJobs
  keyValueStore?: KeyValueStore
  logger: Logger
  /** 購読handlerとcron jobを待つ共通の上限。既定は SHUTDOWN_DRAIN_TIMEOUT_MS。 */
  drainTimeoutMs?: number
}

/**
 * 購読handlerとcron jobの終了を待つ共通の上限。
 * Dockerの既定の猶予(10秒)のうちに、最終保存とcloseの時間を残す。
 */
export const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000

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
        // 購読の受付とcronの起動を同時に止め、実行中のものを共通の期限まで待ってから保存する
        const drainTimeoutMs = dependencies.drainTimeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS
        const [subscriptionResult, drainResult] = await Promise.all([
          runCleanupStep(
            'subscriptions.stop',
            () => dependencies.subscriptions.stop(drainTimeoutMs),
            failures
          ),
          runCleanupStep('jobs.stop', () => dependencies.jobs.stop(drainTimeoutMs), failures),
        ])
        if (subscriptionResult !== undefined && subscriptionResult.timedOutHandlers > 0) {
          dependencies.logger.error('実行中のevent handlerの終了待機がtimeoutしました', {
            handlers: subscriptionResult.timedOutHandlers,
          })
        }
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
