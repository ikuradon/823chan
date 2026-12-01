import { Redis } from 'ioredis'

import type { KeyValueStore } from '@/ports/external-services.js'

export interface RedisClient {
  set(key: string, value: string | number): Promise<unknown>
  quit(): Promise<unknown>
}

export class RedisKeyValueStore implements KeyValueStore {
  private readonly client: RedisClient

  constructor(
    url: string,
    createClient: (url: string) => RedisClient = (value) => new Redis(value)
  ) {
    this.client = createClient(url)
  }

  async set(key: string, value: string | number): Promise<void> {
    await this.client.set(key, value)
  }

  async close(): Promise<void> {
    await this.client.quit()
  }
}
