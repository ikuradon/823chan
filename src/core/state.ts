/** 記録の元になったnote。お知らせはこのnoteへの返信になる。 */
export interface NoteReference {
  eventId: string
  eventPubkey: string
  eventKind: number
  eventTags: string[][]
}

export interface Reminder extends NoteReference {
  remindAt: number
  content: string
}

/** くり返す日。`monthDay` のない月は、その月の最後の日にする。31は月末と同じ。 */
export type RepeatRule =
  | { weekdays: readonly number[]; monthDay?: undefined }
  | { monthDay: number; weekdays?: undefined }

/** くり返しのリマインダ。書き換えずに、新しいobjectに置き換える。 */
export interface RepeatingReminder extends NoteReference {
  rule: RepeatRule
  hour: number
  minute: number
  nextAt: number
  content: string
  /** お話がないので次は送らないと伝えた時刻。止まると伝え直すので、保存しない。 */
  endingNotifiedAt?: number
}

export type EntryKind = 'todo' | 'memo'

/** todoとメモ。書き換えずに、新しいobjectに置き換える。 */
export interface Entry extends NoteReference {
  kind: EntryKind
  /** 本人に見せる番号。消えたあとも、ほかのものには使わない。 */
  number: number
  content: string
  /** お知らせする日時。 */
  dueAt?: number
  /** お知らせを終えたか。 */
  reminded: boolean
}

/** todo・メモ・くり返しのリマインダを使った人の記録。 */
export interface PersonRecord {
  /** 投稿と答えをだれでも読めることを、もう伝えたか。 */
  noticeShown: boolean
  /** 最後に使った番号。 */
  lastTodo: number
  lastMemo: number
  /** 最後にbotに話しかけた時刻（秒）。くり返しのリマインダがある人だけ更新する。 */
  lastTalkAt: number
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
  repeats: RepeatingReminder[]
  entries: Entry[]
  handledEvents: HandledEvent[]
}

export interface UserState {
  counter: number
  failedTimer: number
  infoTimer: number
  loginBonus?: LoginBonus
  person?: PersonRecord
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
    repeats: [],
    entries: [],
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
    user.person !== undefined ||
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
    // 旧JSONにはない
    repeats: defaults.repeats,
    entries: defaults.entries,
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
