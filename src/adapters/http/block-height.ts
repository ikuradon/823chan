import type { AxiosInstance } from 'axios'

import type { BlockHeightProvider } from '@/ports/external-services.js'

export class MempoolBlockHeightProvider implements BlockHeightProvider {
  constructor(private readonly http: AxiosInstance) {}

  async getBlockHeight(): Promise<number> {
    const response = await this.http.get<unknown>('https://mempool.space/api/blocks/tip/height')
    const height = Number(response.data)
    if (!Number.isInteger(height) || height < 0) {
      throw new Error('block height APIから不正な値を受信しました')
    }
    return height
  }
}
