import { pathToFileURL } from 'node:url'
import { hexToBytes } from '@noble/hashes/utils.js'
import { getPublicKey } from 'nostr-tools/pure'

import { createReportingLogger, initSentry, reportError } from '@/adapters/error-reporter.js'
import { ForgottenListFile } from '@/adapters/forgotten-list-file.js'
import { MempoolBlockHeightProvider } from '@/adapters/http/block-height.js'
import { ArgusNoteSearch } from '@/adapters/http/argus-search.js'
import { createHttpClient } from '@/adapters/http/client.js'
import { CoinGeckoCurrencyRateProvider } from '@/adapters/http/currency-rates.js'
import { HttpHealthcheck } from '@/adapters/http/healthcheck.js'
import { CabinetOfficeHolidayCalendar } from '@/adapters/http/holidays.js'
import { ImageHost } from '@/adapters/http/image-host.js'
import { JmaWeatherProvider } from '@/adapters/http/jma-weather.js'
import { GsiLocationProvider } from '@/adapters/http/location.js'
import { NostrPublisher } from '@/adapters/nostr-publisher.js'
import { NostrRelayClient } from '@/adapters/nostr-relay.js'
import { EmojiReactionProvider } from '@/adapters/reactions.js'
import { RedisKeyValueStore } from '@/adapters/redis.js'
import { SqliteMemoryStore } from '@/adapters/sqlite-memory-store.js'
import { StrfryRelayQuery } from '@/adapters/strfry.js'
import { WorkerCalculator } from '@/adapters/worker-calculator.js'
import { configWarnings, loadConfig } from '@/config/environment.js'
import { SystemClock } from '@/core/clock.js'
import { systemRandom } from '@/core/random.js'
import { createCommandRegistry } from '@/features/registry.js'
import { EventFactory } from '@/nostr/event-factory.js'
import { consoleLogger } from '@/ports/logger.js'
import { startBot } from '@/runtime/bot.js'

export async function main(): Promise<void> {
  const config = loadConfig()
  process.env.TZ = config.timezone
  for (const warning of configWarnings(config)) {
    consoleLogger.error(`[config] ${warning}`)
  }

  if (config.sentryDsn !== undefined) {
    initSentry(config.sentryDsn)
  }

  const logger = createReportingLogger(consoleLogger)
  const clock = new SystemClock()
  const privateKey = hexToBytes(config.privateKeyHex)
  const botPublicKey = getPublicKey(privateKey)
  const relay = new NostrRelayClient(config.relayUrl, { logger })
  const eventFactory = new EventFactory(privateKey, clock)
  const publisher = new NostrPublisher(relay, eventFactory, logger)
  const http = createHttpClient()
  const locations = new GsiLocationProvider(http)
  const imageHost = new ImageHost(http, config.blossomServerUrl, eventFactory)
  const relayQuery = new StrfryRelayQuery(config.strfryExecutable)
  const keyValueStore =
    config.redisUrl === undefined ? undefined : new RedisKeyValueStore(config.redisUrl, logger)
  const healthcheck =
    config.healthcheckUrl === undefined
      ? undefined
      : new HttpHealthcheck(http, config.healthcheckUrl)
  const commands = createCommandRegistry({
    basic: {
      blockHeight: new MempoolBlockHeightProvider(http),
      reactions: new EmojiReactionProvider(),
    },
    access: {
      ...(keyValueStore === undefined ? {} : { keyValueStore }),
      adminHex: config.adminHex,
    },
    currency: { rates: new CoinGeckoCurrencyRateProvider(http), logger },
    reminder: { logger },
    search: {
      calculator: new WorkerCalculator(),
      search: new ArgusNoteSearch(http, config.searchApiUrl, { logger }),
    },
    weather: {
      locations,
      weather: new JmaWeatherProvider(http, locations, imageHost, clock, logger),
      logger,
    },
    relayQuery,
    botPublicKey,
    personalData: {
      ...(config.forgottenListKey === undefined
        ? {}
        : {
            forgottenList: new ForgottenListFile(config.forgottenListFile, config.forgottenListKey),
          }),
      ...(config.backupKeptDays === undefined ? {} : { backupKeptDays: config.backupKeptDays }),
    },
    holidays: new CabinetOfficeHolidayCalendar(http, logger),
    logger,
  })

  await startBot({
    relay,
    publisher,
    commands,
    memoryStore: new SqliteMemoryStore(config.stateDbFile, config.memoryFile),
    relayQuery: relayQuery.beforeOthers(),
    ...(healthcheck === undefined ? {} : { healthcheck }),
    ...(keyValueStore === undefined ? {} : { keyValueStore }),
    clock,
    random: systemRandom,
    logger,
    botPublicKey,
    timezone: config.timezone,
  })
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  main().catch((error: unknown) => {
    consoleLogger.error('Botの起動に失敗しました', error)
    reportError(
      'Botの起動に失敗しました',
      error instanceof Error ? error : new Error('不明なerror')
    )
    process.exitCode = 1
  })
}
