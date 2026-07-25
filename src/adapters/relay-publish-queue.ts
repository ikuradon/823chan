import type { Event } from 'nostr-tools/core'

import type { RelayTransport } from '@/adapters/nostr-relay.js'
import { RelayPublishError } from '@/ports/relay-client.js'

const DEFAULT_PUBLISH_QUEUE_LIMIT = 100
const DEFAULT_PUBLISH_TTL_MS = 60_000
const DEFAULT_PUBLISH_RETRY_DELAY_MS = 1_000

export interface RelayPublishQueueOptions {
  publishQueueLimit?: number
  publishTtlMs?: number
  publishRetryDelayMs?: number
  now(): number
  getConnectedRelay(): RelayTransport | undefined
}

interface QueuedPublish {
  event: Event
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
  private readonly publishRetryDelayMs: number
  private readonly now: () => number
  private readonly getConnectedRelay: () => RelayTransport | undefined
  private readonly queue: QueuedPublish[] = []
  private retryTimer?: ReturnType<typeof setTimeout>
  private activePublish?: QueuedPublish
  private flushing = false
  private closed = false

  constructor(options: RelayPublishQueueOptions) {
    this.publishQueueLimit = normalizePositiveInteger(
      options.publishQueueLimit,
      DEFAULT_PUBLISH_QUEUE_LIMIT
    )
    this.publishTtlMs = normalizePositiveNumber(options.publishTtlMs, DEFAULT_PUBLISH_TTL_MS)
    this.publishRetryDelayMs = normalizeNonNegativeNumber(
      options.publishRetryDelayMs,
      DEFAULT_PUBLISH_RETRY_DELAY_MS
    )
    this.now = options.now
    this.getConnectedRelay = options.getConnectedRelay
  }

  get size(): number {
    return this.queue.length + (this.activePublish === undefined ? 0 : 1)
  }

  publish(event: Event): Promise<string> {
    if (this.closed) {
      return Promise.reject(new RelayPublishError('client-closed', 'リレー接続は終了しています'))
    }
    if (this.size >= this.publishQueueLimit) {
      return Promise.reject(
        new RelayPublishError('queue-full', 'リレーのpublish queueが上限に達しました')
      )
    }

    return new Promise<string>((resolve, reject) => {
      const expiresAt = this.now() + this.publishTtlMs
      const entry: QueuedPublish = {
        event,
        resolve,
        reject,
        expiresAt,
        timeout: setTimeout(() => {
          this.expire(entry)
        }, this.publishTtlMs),
        settled: false,
      }
      this.queue.push(entry)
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
      if (
        !this.closed &&
        this.getConnectedRelay() !== undefined &&
        this.queue.length > 0 &&
        this.retryTimer === undefined
      ) {
        this.flush()
      }
    })
  }

  close(error: Error): void {
    if (this.closed) {
      return
    }
    this.closed = true
    this.clearRetryTimer()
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
        this.resolve(entry, reason)
      } catch (error) {
        if (entry.settled || this.closed) {
          continue
        } else if (isDuplicatePublish(error)) {
          this.resolve(entry, error instanceof Error ? error.message : 'duplicate')
        } else if (this.isTransientFailure(relay, error)) {
          entry.lastFailure = error
          this.activePublish = undefined
          this.queue.unshift(entry)
          if (this.getConnectedRelay() === relay) {
            this.scheduleRetry()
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

  private scheduleRetry(): void {
    if (this.retryTimer !== undefined) {
      return
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.flush()
    }, this.publishRetryDelayMs)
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

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }
}

function normalizePositiveNumber(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value <= 0 ? fallback : value
}

function normalizeNonNegativeNumber(value: number | undefined, fallback: number): number {
  return value === undefined || !Number.isFinite(value) || value < 0 ? fallback : value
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
