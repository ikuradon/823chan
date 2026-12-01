import 'dotenv/config'

import { isNonPersistentSqlitePath } from '@/adapters/sqlite-memory-store.js'

export const CONFIG_ENV_KEYS = [
  'TZ',
  'RELAY_URL',
  'PRIVATE_KEY_HEX',
  'ADMIN_HEX',
  'MEMORY_FILE',
  'STATE_DB_FILE',
  'STRFRY_EXEC_PATH',
  'CHEVERETO_BASE_URL',
  'CHEVERETO_API_KEY',
  'CHEVERETO_ALBUM_ID',
  'HEALTHCHECK_URL',
  'REDIS_URL',
  'SENTRY_URL',
  'MEILISEARCH_HOST',
  'MEILISEARCH_API_KEY',
  'MEILISEARCH_INDEX',
] as const

export interface AppConfig {
  relayUrl: string
  privateKeyHex: string
  adminHex: string
  memoryFile: string
  stateDbFile: string
  strfryExecutable: string
  imageHost: {
    baseUrl: string
    apiKey: string
    albumId: string
  }
  healthcheckUrl?: string
  redisUrl?: string
  sentryDsn?: string
  meilisearch: {
    host: string
    apiKey?: string
    index: string
  }
  timezone: string
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const privateKeyHex = env.PRIVATE_KEY_HEX ?? ''
  if (!/^[0-9a-f]{64}$/i.test(privateKeyHex)) {
    throw new Error('PRIVATE_KEY_HEX には64桁のhex秘密鍵が必要です')
  }

  return {
    relayUrl: parseUrl(env.RELAY_URL ?? 'wss://yabu.me', 'RELAY_URL', ['ws:', 'wss:']),
    privateKeyHex,
    adminHex: env.ADMIN_HEX ?? '',
    memoryFile: pathOrDefault(env.MEMORY_FILE, './memory.json'),
    stateDbFile: parseStateDbFile(pathOrDefault(env.STATE_DB_FILE, './memory.sqlite')),
    strfryExecutable: env.STRFRY_EXEC_PATH ?? '/app/strfry',
    imageHost: {
      baseUrl: parseOptionalUrl(env.CHEVERETO_BASE_URL, 'CHEVERETO_BASE_URL'),
      apiKey: env.CHEVERETO_API_KEY ?? '',
      albumId: env.CHEVERETO_ALBUM_ID ?? '',
    },
    healthcheckUrl: optionalUrl(env.HEALTHCHECK_URL, 'HEALTHCHECK_URL'),
    redisUrl: optionalUrl(env.REDIS_URL, 'REDIS_URL', ['redis:', 'rediss:']),
    sentryDsn: optionalUrl(env.SENTRY_URL, 'SENTRY_URL'),
    meilisearch: {
      host: parseUrl(env.MEILISEARCH_HOST ?? 'http://meilisearch:7700', 'MEILISEARCH_HOST'),
      apiKey: optionalString(env.MEILISEARCH_API_KEY),
      index: env.MEILISEARCH_INDEX ?? 'events',
    },
    timezone: env.TZ ?? 'Asia/Tokyo',
  }
}

/** 起動時に知らせるべき設定の不足。起動は止めない。 */
export function configWarnings(config: AppConfig): string[] {
  const warnings: string[] = []
  if (config.meilisearch.apiKey === undefined) {
    warnings.push(
      'MEILISEARCH_API_KEY が未設定です。note検索は認証なしでMeilisearchへ問い合わせます'
    )
  }
  return warnings
}

/** 空（空白のみを含む）なら既定値。指定されたpathは前後の空白も含めて原文のまま使う。 */
function pathOrDefault(value: string | undefined, fallback: string): string {
  return value === undefined || value.trim().length === 0 ? fallback : value
}

function parseStateDbFile(value: string): string {
  if (isNonPersistentSqlitePath(value)) {
    throw new Error('STATE_DB_FILE にはファイルのpathを指定してください（:memory: は使えません）')
  }
  return value
}

function optionalUrl(
  value: string | undefined,
  name: string,
  protocols?: readonly string[]
): string | undefined {
  const normalized = optionalString(value)
  return normalized === undefined ? undefined : parseUrl(normalized, name, protocols)
}

function parseOptionalUrl(value: string | undefined, name: string): string {
  const normalized = optionalString(value)
  return normalized === undefined ? '' : parseUrl(normalized, name)
}

function parseUrl(value: string, name: string, protocols?: readonly string[]): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(`${name} は有効なURLである必要があります`)
  }

  if (protocols !== undefined && !protocols.includes(parsed.protocol)) {
    throw new Error(`${name} のprotocolが不正です`)
  }

  return parsed.toString().replace(/\/$/, '')
}

function optionalString(value: string | undefined): string | undefined {
  const normalized = value?.trim()
  return normalized === undefined || normalized.length === 0 ? undefined : normalized
}
