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
  'BLOSSOM_SERVER_URL',
  'HEALTHCHECK_URL',
  'REDIS_URL',
  'SENTRY_URL',
  'SEARCH_API_URL',
] as const

/** 以前のMeilisearch検索の設定。今は使わないので、残っていれば起動時に知らせる。 */
const LEGACY_SEARCH_ENV_KEYS = ['MEILISEARCH_HOST', 'MEILISEARCH_API_KEY', 'MEILISEARCH_INDEX']

/** 以前のChevereto image hostの設定。同じく起動時に知らせる。 */
const LEGACY_IMAGE_HOST_ENV_KEYS = ['CHEVERETO_BASE_URL', 'CHEVERETO_API_KEY', 'CHEVERETO_ALBUM_ID']

export interface AppConfig {
  relayUrl: string
  privateKeyHex: string
  adminHex: string
  memoryFile: string
  stateDbFile: string
  strfryExecutable: string
  /** 画像を置くBlossom serverのURL。uploadはbotの鍵で署名する。 */
  blossomServerUrl: string
  healthcheckUrl?: string
  redisUrl?: string
  sentryDsn?: string
  /** note検索に使うArgus（NIP-50検索service）のbase URL。認証keyは不要。 */
  searchApiUrl: string
  /** 設定されたままの旧Meilisearch用env key。 */
  legacySearchEnvKeys: readonly string[]
  /** 設定されたままの旧Chevereto用env key。 */
  legacyImageHostEnvKeys: readonly string[]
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
    blossomServerUrl: parseUrl(
      optionalString(env.BLOSSOM_SERVER_URL) ?? 'https://yabu.me',
      'BLOSSOM_SERVER_URL',
      ['http:', 'https:']
    ),
    healthcheckUrl: optionalUrl(env.HEALTHCHECK_URL, 'HEALTHCHECK_URL'),
    redisUrl: optionalUrl(env.REDIS_URL, 'REDIS_URL', ['redis:', 'rediss:']),
    sentryDsn: optionalUrl(env.SENTRY_URL, 'SENTRY_URL'),
    searchApiUrl: parseUrl(
      optionalString(env.SEARCH_API_URL) ?? 'https://search.yabu.me',
      'SEARCH_API_URL',
      ['http:', 'https:']
    ),
    legacySearchEnvKeys: LEGACY_SEARCH_ENV_KEYS.filter(
      (key) => optionalString(env[key]) !== undefined
    ),
    legacyImageHostEnvKeys: LEGACY_IMAGE_HOST_ENV_KEYS.filter(
      (key) => optionalString(env[key]) !== undefined
    ),
    timezone: env.TZ ?? 'Asia/Tokyo',
  }
}

/** 起動時に知らせるべき設定の不足。起動は止めない。 */
export function configWarnings(config: AppConfig): string[] {
  const warnings: string[] = []
  if (config.legacySearchEnvKeys.length > 0) {
    warnings.push(
      `${config.legacySearchEnvKeys.join('、')} は使われなくなりました。note検索は SEARCH_API_URL（${config.searchApiUrl}）へ問い合わせます`
    )
  }
  if (config.legacyImageHostEnvKeys.length > 0) {
    warnings.push(
      `${config.legacyImageHostEnvKeys.join('、')} は使われなくなりました。画像は BLOSSOM_SERVER_URL（${config.blossomServerUrl}）へuploadします`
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
