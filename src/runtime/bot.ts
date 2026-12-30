import type { Clock } from '@/core/clock.js'
import type { CommandDefinition } from '@/core/command.js'
import type { RandomSource } from '@/core/random.js'
import type { Healthcheck, KeyValueStore, RelayQuery } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'
import type { MemoryStore } from '@/ports/memory-store.js'
import type { Publisher } from '@/ports/publisher.js'
import type { RelayClient } from '@/ports/relay-client.js'
import { registerJobs, type RegisteredJobs } from '@/runtime/jobs.js'
import { ReminderDeletions } from '@/runtime/reminder-deletions.js'
import { createShutdownController } from '@/runtime/shutdown.js'
import { registerSubscriptions, type RegisteredSubscriptions } from '@/runtime/subscriptions.js'

export interface ProcessController {
  once(event: 'SIGINT' | 'SIGHUP' | 'SIGTERM' | 'exit', listener: () => void): void
  off(event: 'SIGINT' | 'SIGHUP' | 'SIGTERM' | 'exit', listener: () => void): void
  exit(code: number): never
}

export interface BotDependencies {
  relay: RelayClient
  publisher: Publisher
  commands: readonly CommandDefinition[]
  memoryStore: MemoryStore
  relayQuery: RelayQuery
  healthcheck?: Healthcheck
  keyValueStore?: KeyValueStore
  clock: Clock
  random: RandomSource
  logger: Logger
  botPublicKey: string
  timezone: string
  processController?: ProcessController
}

export async function startBot(dependencies: BotDependencies): Promise<void> {
  const startedAtUnixTime = dependencies.clock.unixTime()
  const state = dependencies.memoryStore.load()
  const processController = dependencies.processController ?? process
  let registeredJobs: RegisteredJobs | undefined
  let registeredSubscriptions: RegisteredSubscriptions | undefined

  const shutdown = createShutdownController({
    state,
    memoryStore: dependencies.memoryStore,
    relay: dependencies.relay,
    subscriptions: {
      async stop(timeoutMs) {
        return registeredSubscriptions === undefined
          ? { timedOutHandlers: 0 }
          : registeredSubscriptions.stop(timeoutMs)
      },
    },
    jobs: {
      async stop(timeoutMs) {
        return registeredJobs === undefined
          ? { timedOutJobNames: [] }
          : registeredJobs.stop(timeoutMs)
      },
    },
    ...(dependencies.keyValueStore === undefined
      ? {}
      : { keyValueStore: dependencies.keyValueStore }),
    logger: dependencies.logger,
  })
  const shutdownAndExit = (reason: string) => {
    void shutdown
      .shutdown(reason)
      .catch((error: unknown) => {
        dependencies.logger.error('終了処理に失敗しました', error)
      })
      .finally(() => processController.exit(0))
  }
  const handleSigint = () => shutdownAndExit('SIGINT')
  const handleSighup = () => shutdownAndExit('SIGHUP')
  const handleSigterm = () => shutdownAndExit('SIGTERM')
  const removeProcessListeners = () => {
    processController.off('SIGINT', handleSigint)
    processController.off('SIGHUP', handleSighup)
    processController.off('SIGTERM', handleSigterm)
    processController.off('exit', shutdown.saveState)
  }

  processController.once('SIGINT', handleSigint)
  processController.once('SIGHUP', handleSighup)
  processController.once('SIGTERM', handleSigterm)
  processController.once('exit', shutdown.saveState)

  try {
    await dependencies.relay.connect()
    dependencies.logger.info('リレーに接続しました')

    const saveState = () => dependencies.memoryStore.save(state)
    const reminderDeletions = new ReminderDeletions({
      relay: dependencies.relay,
      state,
      clock: dependencies.clock,
      logger: dependencies.logger,
      saveState,
    })
    registeredJobs = registerJobs({
      state,
      reminderDeletions,
      memoryStore: dependencies.memoryStore,
      publisher: dependencies.publisher,
      relayQuery: dependencies.relayQuery,
      relay: dependencies.relay,
      ...(dependencies.healthcheck === undefined ? {} : { healthcheck: dependencies.healthcheck }),
      clock: dependencies.clock,
      logger: dependencies.logger,
      timezone: dependencies.timezone,
    })
    registeredSubscriptions = registerSubscriptions({
      relay: dependencies.relay,
      publisher: dependencies.publisher,
      commands: dependencies.commands,
      state,
      reminderDeletions,
      clock: dependencies.clock,
      random: dependencies.random,
      logger: dependencies.logger,
      botPublicKey: dependencies.botPublicKey,
      startedAtUnixTime,
      requestShutdown: () => shutdownAndExit('command'),
      saveState,
    })
  } catch (error) {
    removeProcessListeners()
    await shutdown.shutdown('startup failure')
    throw error
  }
}
