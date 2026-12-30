import type { Event } from 'nostr-tools/core'

import type { RelayTransport } from '@/adapters/nostr-relay.js'
import { type PublishOptions, RelayPublishError } from '@/ports/relay-client.js'

const DEFAULT_PUBLISH_QUEUE_LIMIT = 100
const DEFAULT_PUBLISH_TTL_MS = 60_000
/** 応答のないeventを送り直す回数の上限。 */
const MAX_UNANSWERED_ATTEMPTS = 3
/** 続けてこの数のeventに応答がなければ、接続の方を疑ってつなぎ直す。 */
const UNANSWERED_BEFORE_RECONNECT = 2

export interface RelayPublishQueueOptions {
  publishQueueLimit?: number
  publishTtlMs?: number
  now(): number
  getConnectedRelay(): RelayTransport | undefined
  onTransientFailure(relay: RelayTransport, error: unknown): void
}

interface QueuedPublish {
  event: Event
  priority: boolean
  unansweredAttempts: number
  /** 応答がなくて後ろへ回した。優先のeventでも、ほかより先にはしない。 */
  postponed: boolean
  resolve(reason: string): void
  reject(error: Error): void
  expiresAt: number
  timeout: ReturnType<typeof setTimeout>
  settled: boolean
  lastFailure?: unknown
}

export class RelayPublishQueue {
  private readonly publishQueueLimit: number
  private readonly publishTtlMs: number
  private readonly now: () => number
  private readonly getConnectedRelay: () => RelayTransport | undefined
  private readonly onTransientFailure: (relay: RelayTransport, error: unknown) => void
  private readonly queue: QueuedPublish[] = []
  private activePublish?: QueuedPublish
  private flushing = false
  /** 最後に応答があってから、応答のなかったeventのID。同じeventは何度でも1つと数える。 */
  private readonly unansweredIds = new Set<string>()
  private closed = false

  constructor(options: RelayPublishQueueOptions) {
    this.publishQueueLimit = normalizePositiveInteger(
      options.publishQueueLimit,
      DEFAULT_PUBLISH_QUEUE_LIMIT
    )
    this.publishTtlMs = normalizePositiveNumber(options.publishTtlMs, DEFAULT_PUBLISH_TTL_MS)
    this.now = options.now
    this.getConnectedRelay = options.getConnectedRelay
    this.onTransientFailure = options.onTransientFailure
  }

  get size(): number {
    return this.queue.length + (this.activePublish === undefined ? 0 : 1)
  }

  publish(event: Event, { priority = false }: PublishOptions = {}): Promise<string> {
    if (this.closed) {
      return Promise.reject(new RelayPublishError('client-closed', 'リレー接続は終了しています'))
    }
    if (this.countWaiting(priority) >= this.publishQueueLimit) {
      return Promise.reject(
        new RelayPublishError('queue-full', 'リレーのpublish queueが上限に達しました')
      )
    }

    return new Promise<string>((resolve, reject) => {
      const expiresAt = this.now() + this.publishTtlMs
      const entry: QueuedPublish = {
        event,
        priority,
        unansweredAttempts: 0,
        postponed: false,
        resolve,
        reject,
        expiresAt,
        timeout: setTimeout(() => {
          this.expire(entry)
        }, this.publishTtlMs),
        settled: false,
      }
      this.enqueue(entry)
      this.flush()
    })
  }

  flush(): void {
    if (this.closed || this.flushing || this.getConnectedRelay() === undefined) {
      return
    }

    this.flushing = true
    void this.run().finally(() => {
      this.flushing = false
      if (!this.closed && this.getConnectedRelay() !== undefined && this.queue.length > 0) {
        this.flush()
      }
    })
  }

  close(error: Error): void {
    if (this.closed) {
      return
    }
    this.closed = true
    const publishError = new RelayPublishError('client-closed', error.message, {
      cause: error,
    })
    for (const entry of [...this.queue]) {
      this.reject(entry, publishError)
    }
    this.queue.splice(0)
    if (this.activePublish !== undefined) {
      this.reject(this.activePublish, publishError)
    }
  }

  private countWaiting(priority: boolean): number {
    const entries =
      this.activePublish === undefined ? this.queue : [...this.queue, this.activePublish]
    return entries.filter((entry) => entry.priority === priority).length
  }

  /** 優先のeventは、優先でないものより前の最後尾に入れる。 */
  private enqueue(entry: QueuedPublish): void {
    const index =
      entry.priority && !entry.postponed
        ? this.queue.findIndex(({ priority, postponed }) => !priority || postponed)
        : -1
    this.queue.splice(index < 0 ? this.queue.length : index, 0, entry)
  }

  private async run(): Promise<void> {
    while (!this.closed) {
      const relay = this.getConnectedRelay()
      if (relay === undefined) {
        return
      }

      const entry = this.queue.shift()
      if (entry === undefined) {
        return
      }
      if (entry.settled) {
        continue
      }
      if (entry.expiresAt <= this.now()) {
        this.reject(entry, createExpirationError(entry))
        continue
      }

      this.activePublish = entry
      try {
        const reason = await relay.publish(entry.event)
        this.unansweredIds.clear()
        this.resolve(entry, reason)
      } catch (error) {
        const unanswered = this.isUnanswered(relay, error)
        if (unanswered) {
          this.unansweredIds.add(entry.event.id)
        } else {
          this.unansweredIds.clear()
        }
        if (this.closed) {
          continue
        } else if (unanswered) {
          this.activePublish = undefined
          this.postpone(entry, error)
          if (this.unansweredIds.size >= UNANSWERED_BEFORE_RECONNECT) {
            this.unansweredIds.clear()
            this.onTransientFailure(relay, error)
            return
          }
        } else if (entry.settled) {
          continue
        } else if (isDuplicatePublish(error)) {
          this.resolve(entry, error instanceof Error ? error.message : 'duplicate')
        } else if (this.isTransientFailure(relay, error)) {
          entry.lastFailure = error
          this.activePublish = undefined
          this.queue.unshift(entry)
          if (this.getConnectedRelay() === relay) {
            this.onTransientFailure(relay, error)
          }
          return
        } else {
          const cause = toError(error)
          this.reject(
            entry,
            new RelayPublishError('relay-rejected', cause.message, {
              cause,
            })
          )
        }
      } finally {
        if (this.activePublish === entry) {
          this.activePublish = undefined
        }
      }
    }
  }

  /** 接続は生きているのに、このeventへの応答だけがなかった。 */
  private isUnanswered(relay: RelayTransport, error: unknown): boolean {
    return (
      relay.connected &&
      this.getConnectedRelay() === relay &&
      error instanceof Error &&
      error.message === 'publish timed out'
    )
  }

  /** ほかのeventを待たせないよう後ろへ回し、上限まで送ったものはあきらめる。 */
  private postpone(entry: QueuedPublish, error: unknown): void {
    if (entry.settled) {
      return
    }
    entry.lastFailure = error
    entry.unansweredAttempts += 1
    if (entry.unansweredAttempts >= MAX_UNANSWERED_ATTEMPTS) {
      this.reject(entry, createExpirationError(entry))
    } else {
      entry.postponed = true
      this.enqueue(entry)
    }
  }

  private isTransientFailure(relay: RelayTransport, error: unknown): boolean {
    if (!relay.connected || this.getConnectedRelay() !== relay) {
      return true
    }
    const code = getErrorCode(error)
    if (code !== undefined && TRANSIENT_NETWORK_ERROR_CODES.has(code)) {
      return true
    }
    const message = error instanceof Error ? error.message : String(error)
    return /timed?\s*out|closed connection|connection closed|websocket|socket hang up|network error/i.test(
      message
    )
  }

  private expire(entry: QueuedPublish): void {
    if (entry.settled) {
      return
    }
    const queueIndex = this.queue.indexOf(entry)
    if (queueIndex >= 0) {
      this.queue.splice(queueIndex, 1)
    }
    this.reject(entry, createExpirationError(entry))
  }

  private resolve(entry: QueuedPublish, reason: string): void {
    if (entry.settled) {
      return
    }
    entry.settled = true
    clearTimeout(entry.timeout)
    entry.resolve(reason)
  }

  private reject(entry: QueuedPublish, error: Error): void {
    if (entry.settled) {
      return
    }
    entry.settled = true
    clearTimeout(entry.timeout)
    entry.reject(error)
  }
}

function normalizePositiveNumber(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value <= 0 ? fallback : value
}

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isInteger(value) || value <= 0 ? fallback : value
}

function isDuplicatePublish(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /^duplicate:/i.test(message)
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTDOWN',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_NETWORK',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
])

function getErrorCode(error: unknown): string | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    typeof error.code !== 'string'
  ) {
    return undefined
  }
  return error.code.toUpperCase()
}

function createExpirationError(entry: QueuedPublish): RelayPublishError {
  return new RelayPublishError('queue-expired', 'リレーへのpublish待機が期限切れになりました', {
    ...(entry.lastFailure === undefined ? {} : { cause: entry.lastFailure }),
  })
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
