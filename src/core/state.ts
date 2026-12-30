export interface Reminder {
  remindAt: number
  eventId: string
  eventPubkey: string
  eventKind: number
  eventTags: string[][]
  content: string
}

export interface CurrencyData {
  updateAt: number
  btc2usd: number
  btc2jpy: number
  usd2jpy: number
}

export interface HimawariCache {
  lastHimawariDate: number
  lastHimawariUrl: string
}

export interface LoginBonus {
  lastLoginTime: number
  consecutiveLoginCount: number
  totalLoginCount: number
}

/** 答え終えたevent。keyはevent IDか、名前への応答なら `name:` をつけたもの。 */
export interface HandledEvent {
  key: string
  createdAt: number
}

export interface SystemState {
  schemaVersion: number
  himawariCache: HimawariCache
  currencyData: CurrencyData
  responseTimer: number
  statusTimer: number
  reminderList: Reminder[]
  handledEvents: HandledEvent[]
}

export interface UserState {
  counter: number
  failedTimer: number
  infoTimer: number
  loginBonus?: LoginBonus
}

export interface BotState {
  system: SystemState
  users: Map<string, UserState>
}

export const CURRENT_STATE_SCHEMA_VERSION = 1

export function createDefaultSystemState(): SystemState {
  return {
    schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
    himawariCache: {
      lastHimawariDate: 0,
      lastHimawariUrl: '',
    },
    currencyData: {
      updateAt: 0,
      btc2usd: 0,
      btc2jpy: 0,
      usd2jpy: 0,
    },
    responseTimer: 0,
    statusTimer: 0,
    reminderList: [],
    handledEvents: [],
  }
}

export function createDefaultUserState(): UserState {
  return {
    counter: 0,
    failedTimer: 0,
    infoTimer: 0,
  }
}

export const INFO_COOLDOWN_SECONDS = 10 * 60
export const UNKNOWN_COMMAND_COOLDOWN_SECONDS = 5 * 60

/** 既定値と同じ意味しか持たないstateは、保存しなくてよい。 */
export function hasUserRecord(user: UserState, now: number): boolean {
  return (
    user.counter !== 0 ||
    user.loginBonus !== undefined ||
    now - user.infoTimer < INFO_COOLDOWN_SECONDS ||
    now - user.failedTimer < UNKNOWN_COMMAND_COOLDOWN_SECONDS
  )
}

export function normalizeSystemState(value: unknown): SystemState {
  const defaults = createDefaultSystemState()
  const record = asRecord(value)
  const sourceVersion = asFiniteNumber(record.schemaVersion, 0)
  if (sourceVersion > CURRENT_STATE_SCHEMA_VERSION) {
    throw new Error(
      `未対応のstate schema versionです: ${sourceVersion} > ${CURRENT_STATE_SCHEMA_VERSION}`
    )
  }

  return {
    schemaVersion: CURRENT_STATE_SCHEMA_VERSION,
    himawariCache: normalizeHimawariCache(record.himawariCache, defaults.himawariCache),
    currencyData: normalizeCurrencyData(record.currencyData, defaults.currencyData),
    responseTimer: asFiniteNumber(record.responseTimer, defaults.responseTimer),
    statusTimer: asFiniteNumber(record.statusTimer, defaults.statusTimer),
    reminderList: Array.isArray(record.reminderList)
      ? record.reminderList.map(normalizeReminder).filter((item): item is Reminder => item !== null)
      : defaults.reminderList,
    handledEvents: Array.isArray(record.handledEvents)
      ? record.handledEvents.map(asRecord).map(({ key, createdAt }) => ({
          key: asString(key, ''),
          createdAt: asFiniteNumber(createdAt, 0),
        }))
      : defaults.handledEvents,
  }
}

export function normalizeUserState(value: unknown): UserState {
  const defaults = createDefaultUserState()
  const record = asRecord(value)
  const loginBonus = normalizeLoginBonus(record.loginBonus)

  return {
    counter: asFiniteNumber(record.counter, defaults.counter),
    failedTimer: asFiniteNumber(record.failedTimer, defaults.failedTimer),
    infoTimer: asFiniteNumber(record.infoTimer, defaults.infoTimer),
    ...(loginBonus === undefined ? {} : { loginBonus }),
  }
}

function normalizeHimawariCache(value: unknown, defaults: HimawariCache): HimawariCache {
  const record = asRecord(value)
  return {
    lastHimawariDate: asFiniteNumber(record.lastHimawariDate, defaults.lastHimawariDate),
    lastHimawariUrl: asString(record.lastHimawariUrl, defaults.lastHimawariUrl),
  }
}

function normalizeCurrencyData(value: unknown, defaults: CurrencyData): CurrencyData {
  const record = asRecord(value)
  return {
    updateAt: asFiniteNumber(record.updateAt, defaults.updateAt),
    btc2usd: asFiniteNumber(record.btc2usd, defaults.btc2usd),
    btc2jpy: asFiniteNumber(record.btc2jpy, defaults.btc2jpy),
    usd2jpy: asFiniteNumber(record.usd2jpy, defaults.usd2jpy),
  }
}

function normalizeLoginBonus(value: unknown): LoginBonus | undefined {
  if (!isRecord(value)) {
    return undefined
  }

  return {
    lastLoginTime: asFiniteNumber(value.lastLoginTime, 0),
    consecutiveLoginCount: asFiniteNumber(value.consecutiveLoginCount, 0),
    totalLoginCount: asFiniteNumber(value.totalLoginCount, 0),
  }
}

function normalizeReminder(value: unknown): Reminder | null {
  if (!isRecord(value)) {
    return null
  }

  const eventTags = Array.isArray(value.eventTags)
    ? value.eventTags
        .filter(Array.isArray)
        .map((tag) => tag.filter((item): item is string => typeof item === 'string'))
    : []

  return {
    remindAt: asFiniteNumber(value.remindAt, 0),
    eventId: asString(value.eventId, ''),
    eventPubkey: asString(value.eventPubkey, ''),
    eventKind: asFiniteNumber(value.eventKind, 1),
    eventTags,
    content: asString(value.content, ''),
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}
