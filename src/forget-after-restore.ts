import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { format, fromUnixTime } from 'date-fns'

import { ForgottenListFile } from '@/adapters/forgotten-list-file.js'
import { RedisKeyValueStore } from '@/adapters/redis.js'
import { SqliteMemoryStore } from '@/adapters/sqlite-memory-store.js'
import { type AppConfig, loadConfig } from '@/config/environment.js'
import { personalDataSources } from '@/features/registry.js'
import type { KeyValueStore } from '@/ports/external-services.js'
import { consoleLogger, type Logger } from '@/ports/logger.js'
import { forgetAgain, type ForgetAgainCount } from '@/runtime/forgotten-accounts.js'

/** `2026-01-02T03:04:05+09:00`。時差のない書き方は、読み違えるので受け付けない。 */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/

/**
 * バックアップから戻したあと、botを起動する前に1度動かす。数だけを書き、だれのものかは書かない。
 * 全部消し終えたらtrueを返す。
 */
export async function forgetAfterRestore(
  args: readonly string[],
  config: AppConfig,
  logger: Logger = consoleLogger,
  connect: (url: string) => KeyValueStore = (url) => new RedisKeyValueStore(url, logger)
): Promise<boolean> {
  const { dryRun, redisCopiedAt } = readOptions(args, config)
  if (config.forgottenListKey === undefined) {
    throw new Error('FORGOTTEN_LIST_KEY が必要です')
  }
  // 場所を間違えたときに、空のstateを新しく作らない
  if (!existsSync(config.stateDbFile)) {
    throw new Error('STATE_DB_FILE のファイルがありません')
  }
  if (!existsSync(config.forgottenListFile)) {
    throw new Error('FORGOTTEN_LIST_FILE のファイルがありません')
  }

  const requests = new ForgottenListFile(config.forgottenListFile, config.forgottenListKey).read()
  const store = new SqliteMemoryStore(config.stateDbFile, config.memoryFile)
  const keyValueStore =
    redisCopiedAt === undefined || config.redisUrl === undefined
      ? undefined
      : connect(config.redisUrl)
  try {
    const state = store.load()
    const savedAt = store.savedAt()
    const result = await forgetAgain({
      requests,
      sources: personalDataSources(keyValueStore),
      state,
      // 保存の時刻を進めると、新しい名簿でやり直しても、残りを消せなくなる
      saveState: () => store.saveKeepingTime(state),
      ...(savedAt === undefined ? {} : { stateCopiedAt: savedAt }),
      ...(redisCopiedAt === undefined ? {} : { externalCopiedAt: redisCopiedAt }),
      dryRun,
      logger,
    })

    logger.info(`名簿: ${requests.times.length}人、読めない行 ${requests.unreadableLines}行`)
    logger.info(
      savedAt === undefined
        ? 'stateを最後に保存した日時: 記録なし（どの頼みよりも古いとみなします）'
        : `stateを最後に保存した日時: ${time(savedAt)}（バックアップの日時より新しければ、先にbotが動いています。戻し直してください）`
    )
    logger.info(`state: ${counts(result.state)}`)
    logger.info(
      result.external === undefined
        ? 'Redis: 触っていません'
        : `Redis: ${counts(result.external)}、消せなかった人 ${result.external.failed}人`
    )
    const { requested, found } = result.state
    if (requested > 0 && found + (result.external?.found ?? 0) === 0) {
      logger.info(
        '当てはまる人がいません。まだ1度も消していないなら、FORGOTTEN_LIST_KEY が当時と同じか確かめてください'
      )
    }
    const failed = result.external?.failed ?? 0
    logger.info(
      dryRun
        ? '試しただけで、何も消していません'
        : failed === 0
          ? '終わりました'
          : '消せなかった記録があります。もう一度動かしてください'
    )
    return failed === 0
  } finally {
    store.close()
    await keyValueStore?.close()
  }
}

function readOptions(args: readonly string[], config: AppConfig) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      'dry-run': { type: 'boolean', default: false },
      'redis-copied-at': { type: 'string' },
      'without-redis': { type: 'boolean', default: false },
    },
  })
  const copiedAt = values['redis-copied-at']
  const withoutRedis = values['without-redis']
  if (config.redisUrl === undefined && copiedAt !== undefined) {
    throw new Error('--redis-copied-at を使うには REDIS_URL が必要です')
  }
  if (config.redisUrl !== undefined && (copiedAt === undefined) !== withoutRedis) {
    throw new Error(
      'Redisも戻したなら --redis-copied-at=<バックアップの中身の日時>、戻していないなら --without-redis の、どちらか1つが必要です'
    )
  }
  return {
    dryRun: values['dry-run'],
    ...(copiedAt === undefined ? {} : { redisCopiedAt: parseTime(copiedAt) }),
  }
}

function parseTime(value: string): number {
  const at = ISO_TIME.test(value) ? Date.parse(value) : Number.NaN
  if (Number.isNaN(at) || at > Date.now()) {
    throw new Error(
      '--redis-copied-at には 2026-01-02T03:04:05+09:00 の形で、過ぎた日時を書いてください'
    )
  }
  return Math.floor(at / 1_000)
}

function counts({ requested, found }: ForgetAgainCount): string {
  return `コピーのあとに頼んだ人 ${requested}人、そのうち記録のある人 ${found}人`
}

function time(at: number): string {
  return format(fromUnixTime(at), 'yyyy-MM-dd HH:mm:ss')
}

const entrypoint = process.argv[1]
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  Promise.resolve()
    .then(() => {
      const config = loadConfig()
      process.env.TZ = config.timezone
      return forgetAfterRestore(process.argv.slice(2), config)
    })
    .then((finished) => {
      if (!finished) process.exitCode = 1
    })
    .catch((error: unknown) => {
      consoleLogger.error('消し直せませんでした', error)
      process.exitCode = 1
    })
}
