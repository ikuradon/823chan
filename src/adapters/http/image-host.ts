import type { AxiosInstance } from 'axios'

export interface ImageHostConfig {
  baseUrl: string
  apiKey: string
  albumId: string
}

export class ImageHost {
  constructor(
    private readonly http: AxiosInstance,
    private readonly config: ImageHostConfig
  ) {}

  async upload(title: string, buffer: Buffer): Promise<string> {
    if (
      this.config.baseUrl.length === 0 ||
      this.config.apiKey.length === 0 ||
      this.config.albumId.length === 0
    ) {
      throw new Error('image hostの設定が不足しています')
    }

    const form = new FormData()
    form.append('source', buffer.toString('base64'))
    form.append('title', title)
    form.append('album_id', this.config.albumId)
    form.append('format', 'json')

    const response = await this.http.post<unknown>(`${this.config.baseUrl}/api/1/upload`, form, {
      headers: {
        'X-API-Key': this.config.apiKey,
      },
    })
    return parseImageUrl(response.data)
  }
}

function parseImageUrl(value: unknown): string {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('image' in value) ||
    typeof value.image !== 'object' ||
    value.image === null ||
    !('url' in value.image) ||
    typeof value.image.url !== 'string'
  ) {
    throw new Error('image host responseにURLがありません')
  }
  return value.image.url
}
