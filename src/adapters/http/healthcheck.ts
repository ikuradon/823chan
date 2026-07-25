import type { AxiosInstance } from 'axios'

import type { Healthcheck } from '@/ports/external-services.js'

export class HttpHealthcheck implements Healthcheck {
  constructor(
    private readonly http: AxiosInstance,
    private readonly url: string
  ) {}

  async ping(): Promise<unknown> {
    return (await this.http.get<unknown>(this.url)).data
  }
}
