import type { Clock } from '@/core/clock.js'
import type { CommandDefinition } from '@/core/command.js'
import type { RandomSource } from '@/core/random.js'
import type {
  CurrencyRateProvider,
  Healthcheck,
  KeyValueStore,
  RelayQuery,
} from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'
import type { MemoryStore } from '@/ports/memory-store.js'
import type { Publisher } from '@/ports/publisher.js'
import type { RelayClient } from '@/ports/relay-client.js'
import { registerJobs, type RegisteredJobs } from '@/runtime/jobs.js'
import { createShutdownController } from '@/runtime/shutdown.js'
import { registerSubscriptions } from '@/runtime/subscriptions.js'

export interface ProcessController {
  once(event: 'SIGINT' | 'SIGHUP' | 'SIGTERM' | 'exit', listener: () => void): void
  exit(code: number): never
}

export interface BotDependencies {
  relay: RelayClient
  publisher: Publisher
  commands: readonly CommandDefinition[]
  memoryStore: MemoryStore
  relayQuery: RelayQuery
  currencyRates: CurrencyRateProvider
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

  const shutdown = createShutdownController({
    state,
    memoryStore: dependencies.memoryStore,
    relay: dependencies.relay,
    jobs: {
      stop() {
        registeredJobs?.stop()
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

  try {
    await dependencies.relay.connect()
    dependencies.logger.info('リレーに接続しました')

    registeredJobs = registerJobs({
      state,
      memoryStore: dependencies.memoryStore,
      publisher: dependencies.publisher,
      relayQuery: dependencies.relayQuery,
      currencyRates: dependencies.currencyRates,
      ...(dependencies.healthcheck === undefined ? {} : { healthcheck: dependencies.healthcheck }),
      clock: dependencies.clock,
      logger: dependencies.logger,
      timezone: dependencies.timezone,
    })
    registerSubscriptions({
      relay: dependencies.relay,
      publisher: dependencies.publisher,
      commands: dependencies.commands,
      state,
      clock: dependencies.clock,
      random: dependencies.random,
      logger: dependencies.logger,
      botPublicKey: dependencies.botPublicKey,
      startedAtUnixTime,
      requestShutdown: () => shutdownAndExit('command'),
    })

    processController.once('SIGINT', () => shutdownAndExit('SIGINT'))
    processController.once('SIGHUP', () => shutdownAndExit('SIGHUP'))
    processController.once('SIGTERM', () => shutdownAndExit('SIGTERM'))
    processController.once('exit', shutdown.saveState)
  } catch (error) {
    await shutdown.shutdown('startup failure')
    throw error
  }
}
