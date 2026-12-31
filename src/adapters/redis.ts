import { Redis } from 'ioredis'

import type { KeyValueStore } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'

const TIMEOUT_MS = 3_000

export interface RedisClient {
  get(key: string): Promise<string | null>
  set(key: string, value: string | number): Promise<unknown>
  set(key: string, value: string | number, unit: 'PX', lifetimeMs: number): Promise<unknown>
  del(...keys: string[]): Promise<unknown>
  scan(
    cursor: string,
    matchToken: 'MATCH',
    pattern: string,
    countToken: 'COUNT',
    count: number
  ): Promise<[cursor: string, keys: string[]]>
  quit(): Promise<unknown>
  disconnect(): void
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'ready', listener: () => void): unknown
}

/** 接続できないときは、つながるまで待たずに数秒で失敗させる。 */
function connect(url: string): RedisClient {
  return new Redis(url, {
    connectTimeout: TIMEOUT_MS,
    commandTimeout: TIMEOUT_MS,
    maxRetriesPerRequest: 1,
  })
}

export class RedisKeyValueStore implements KeyValueStore {
  private readonly client: RedisClient

  constructor(url: string, logger: Logger, createClient: (url: string) => RedisClient = connect) {
    this.client = createClient(url)
    let failing = false
    // つなぎ直すたびに起きるので、最初の1回だけ記録する
    this.client.on('error', (error) => {
      if (!failing) logger.error('Redisの接続に問題があります', error)
      failing = true
    })
    this.client.on('ready', () => {
      failing = false
    })
  }

  get(key: string): Promise<string | null> {
    return this.client.get(key)
  }

  async set(key: string, value: string | number, lifetimeMs?: number): Promise<void> {
    if (lifetimeMs === undefined) {
      await this.client.set(key, value)
    } else {
      await this.client.set(key, value, 'PX', lifetimeMs)
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    await this.client.del(...keys)
  }

  /** `KEYS` と違い、Redisを止めずに少しずつ読む。同じkeyが2度返ることがある。 */
  async keys(prefix: string): Promise<string[]> {
    const found = new Set<string>()
    let cursor = '0'
    do {
      const [next, keys] = await this.client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1_000)
      for (const key of keys) found.add(key)
      cursor = next
    } while (cursor !== '0')
    return [...found]
  }

  async close(): Promise<void> {
    try {
      await this.client.quit()
    } catch {
      // 接続できていないときのquitは失敗する。再接続だけ止める
      this.client.disconnect()
    }
  }
}
