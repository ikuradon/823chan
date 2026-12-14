import { isAxiosError, type AxiosInstance } from 'axios'

import type { NoteSearch, NoteSearchResult } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'

export interface ArgusNoteSearchOptions {
  /** 1回の検索で返すnote数。Argusの上限は100。 */
  limit?: number
  /** 1分間にbotから送る検索の上限。超えた分は送らずに `rate_limited` とする。 */
  maxRequestsPerMinute?: number
  /** 同時に待つ検索の上限。超えた分は送らずに `rate_limited` とする。 */
  maxConcurrentRequests?: number
  /** 429に `Retry-After` が無いときに待つ秒数。 */
  defaultRetryAfterSeconds?: number
  /** `Retry-After` を信じて待つ最長の秒数。 */
  maxRetryAfterSeconds?: number
  now?: () => number
  logger?: Logger
}

const NOTE_ID = /^[0-9a-f]{64}$/

/**
 * search.yabu.me（Argus）のHTTP Search API（`POST /api/search`）でkind 1のnoteを探す。
 * 検索serviceはbotやrelayと同じIPからのrequestをまとめてrate limitするため、
 * 送信数をbot側でも抑え、429の後は `Retry-After` の間は問い合わせない。
 */
export class ArgusNoteSearch implements NoteSearch {
  private readonly endpoint: string
  private readonly limit: number
  private readonly maxRequestsPerMinute: number
  private readonly maxConcurrentRequests: number
  private readonly defaultRetryAfterSeconds: number
  private readonly maxRetryAfterSeconds: number
  private readonly now: () => number
  private readonly logger: Logger | undefined
  private readonly recentRequests: number[] = []
  private blockedUntil = 0
  private inFlight = 0

  constructor(
    private readonly http: AxiosInstance,
    baseUrl: string,
    options: ArgusNoteSearchOptions = {}
  ) {
    this.endpoint = `${baseUrl.replace(/\/+$/, '')}/api/search`
    this.limit = options.limit ?? 5
    this.maxRequestsPerMinute = options.maxRequestsPerMinute ?? 10
    this.maxConcurrentRequests = options.maxConcurrentRequests ?? 2
    this.defaultRetryAfterSeconds = options.defaultRetryAfterSeconds ?? 30
    this.maxRetryAfterSeconds = options.maxRetryAfterSeconds ?? 300
    this.now = options.now ?? Date.now
    this.logger = options.logger
  }

  async search(keyword: string): Promise<NoteSearchResult> {
    const now = this.now()
    if (now < this.blockedUntil) {
      return {
        status: 'rate_limited',
        retryAfterSeconds: Math.ceil((this.blockedUntil - now) / 1000),
      }
    }
    while (this.recentRequests.length > 0 && (this.recentRequests[0] ?? 0) <= now - 60_000) {
      this.recentRequests.shift()
    }
    if (this.inFlight >= this.maxConcurrentRequests) {
      return { status: 'rate_limited' }
    }
    if (this.recentRequests.length >= this.maxRequestsPerMinute) {
      const oldest = this.recentRequests[0] ?? now
      return {
        status: 'rate_limited',
        retryAfterSeconds: Math.ceil((oldest + 60_000 - now) / 1000),
      }
    }
    this.recentRequests.push(now)

    this.inFlight += 1
    let data: unknown
    try {
      const response = await this.http.post<unknown>(
        this.endpoint,
        { q: buildQuery(keyword), limit: this.limit },
        { headers: { 'Content-Type': 'application/json' } }
      )
      data = response.data
    } catch (error) {
      return this.failure(error)
    } finally {
      this.inFlight -= 1
    }

    const noteIds = parseNoteIds(data)
    if (noteIds === null) {
      this.logger?.error('検索APIのresponseの形式が不正です')
      return { status: 'unavailable' }
    }
    return { status: 'found', noteIds }
  }

  private failure(error: unknown): NoteSearchResult {
    if (!isAxiosError(error) || error.response === undefined) {
      this.logger?.error('検索APIに接続できませんでした', describeError(error))
      return { status: 'unavailable' }
    }

    const status = error.response.status
    const code = errorCode(error.response.data)
    if (status === 429) {
      const seconds = Math.min(
        parseRetryAfter(error.response.headers['retry-after'], this.now()) ??
          this.defaultRetryAfterSeconds,
        this.maxRetryAfterSeconds
      )
      // 並行した429のうち短い方で、先に決めた待ち時間を縮めない
      this.blockedUntil = Math.max(this.blockedUntil, this.now() + seconds * 1000)
      const waitSeconds = Math.ceil((this.blockedUntil - this.now()) / 1000)
      this.logger?.error('検索APIのrate limitに達しました', {
        status,
        retryAfterSeconds: waitSeconds,
      })
      return { status: 'rate_limited', retryAfterSeconds: waitSeconds }
    }
    if (status === 422 && code === 'query_too_expensive') {
      return { status: 'too_expensive' }
    }
    // result_too_large は検索式ではなく、返すeventが大きすぎて返せなかった場合
    if ((status === 400 || status === 413 || status === 422) && code !== 'result_too_large') {
      return { status: 'invalid_query' }
    }

    this.logger?.error('検索APIがエラーを返しました', { status, code })
    return { status: 'unavailable' }
  }
}

/**
 * 利用者の語をそのまま検索式として括弧で包み、kind 1に絞る。
 * 空白で区切った語はAND、`OR` や `-語` はArgusの検索文法どおりに働く。
 * 引用したphraseだけの検索はArgusで `query_too_expensive` になりやすいので、語を引用しない。
 * 括弧を閉じる語で `kind:1` の条件を外せても、kind 1以外のeventは結果から除く。
 */
export function buildQuery(keyword: string): string {
  return `kind:1 (${keyword})`
}

function parseNoteIds(data: unknown): string[] | null {
  if (!isRecord(data) || !Array.isArray(data.hits)) {
    return null
  }
  const ids: string[] = []
  for (const hit of data.hits) {
    if (!isRecord(hit) || !isRecord(hit.event)) {
      return null
    }
    const { id, kind } = hit.event
    if (typeof id !== 'string' || !NOTE_ID.test(id) || !Number.isInteger(kind)) {
      return null
    }
    if (kind === 1) {
      ids.push(id)
    }
  }
  return ids
}

function errorCode(data: unknown): string | undefined {
  return isRecord(data) && typeof data.code === 'string' ? data.code : undefined
}

/** `Retry-After` の秒数またはHTTP-dateを、今からの秒数（1以上）にする。 */
function parseRetryAfter(value: unknown, now: number): number | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return undefined
  }
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    return Math.max(1, Number(trimmed))
  }
  const date = Date.parse(trimmed)
  return Number.isNaN(date) ? undefined : Math.max(1, Math.ceil((date - now) / 1000))
}

function describeError(error: unknown): unknown {
  if (isAxiosError(error)) {
    return { code: error.code, message: error.message }
  }
  return error
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
