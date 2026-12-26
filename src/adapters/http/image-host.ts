import { createHash } from 'node:crypto'
import { isAxiosError, type AxiosInstance } from 'axios'
import type { Event } from 'nostr-tools/core'

/** Blossom（BUD-11）のupload用tokenに署名する。 */
export interface BlossomUploadSigner {
  blossomUpload(content: string, sha256: string, serverDomain: string): Event
}

const IMAGE_TYPE = 'image/webp'
const IMAGE_EXTENSION = '.webp'
const SHOWN_AS_IMAGE = /\.(?:webp|png|jpe?g|gif|avif)$/i

/** Blossom server（BUD-02 `PUT /upload`）へwebp画像を置く。 */
export class ImageHost {
  constructor(
    private readonly http: AxiosInstance,
    private readonly serverUrl: string,
    private readonly signer: BlossomUploadSigner,
    private readonly timeoutMilliseconds = 30_000
  ) {}

  async upload(title: string, buffer: Buffer): Promise<string> {
    const sha256 = createHash('sha256').update(buffer).digest('hex')
    const token = this.signer.blossomUpload(
      `Upload ${title}${IMAGE_EXTENSION}`,
      sha256,
      new URL(this.serverUrl).hostname
    )
    return parseDescriptor(await this.put(buffer, token), sha256)
  }

  private async put(buffer: Buffer, token: Event): Promise<unknown> {
    // axiosのtimeoutは無通信の時間しか測らないので、全体の期限はsignalで切る
    const signal = AbortSignal.timeout(this.timeoutMilliseconds)
    try {
      const response = await this.http.put<unknown>(`${this.serverUrl}/upload`, buffer, {
        headers: {
          // BUD-11: パディングなしのbase64url
          Authorization: `Nostr ${Buffer.from(JSON.stringify(token)).toString('base64url')}`,
          'Content-Type': IMAGE_TYPE,
          'Content-Length': buffer.length,
        },
        timeout: this.timeoutMilliseconds,
        signal,
        // 署名したtokenを設定したserver以外へ送らない
        maxRedirects: 0,
        validateStatus: (status) => status === 200 || status === 201,
      })
      return response.data
    } catch (error) {
      // AxiosErrorはAuthorization headerを持つので、causeにも入れずに作り直す
      throw new Error(describeFailure(error, signal.aborted))
    }
  }
}

function describeFailure(error: unknown, timedOut: boolean): string {
  if (isAxiosError(error) && error.response !== undefined) {
    const { status, headers } = error.response
    const reason: unknown = headers['x-reason']
    const detail =
      typeof reason === 'string' && reason.length > 0 ? `, X-Reason: ${reason.slice(0, 300)}` : ''
    return `画像のuploadをBlossom serverに拒否されました (status: ${status}${detail})`
  }
  const code = isAxiosError(error) ? error.code : undefined
  if (timedOut || code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
    return '画像のuploadがtimeoutしました'
  }
  return `Blossom serverに接続できませんでした (${code ?? 'unknown'})`
}

function parseDescriptor(value: unknown, sha256: string): string {
  if (typeof value !== 'object' || value === null || !('sha256' in value) || !('url' in value)) {
    throw new Error('Blossom serverのresponseの形式が不正です')
  }
  if (value.sha256 !== sha256) {
    throw new Error('Blossom serverが返したsha256が送った画像と一致しません')
  }
  const url = typeof value.url === 'string' ? URL.parse(value.url) : null
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new Error('Blossom serverが返したURLが不正です')
  }
  return withImageExtension(url, sha256).href
}

/** `/<sha256>` には任意の拡張子を付けられる（BUD-01）ので、画像の拡張子がなければ付ける。 */
function withImageExtension(url: URL, sha256: string): URL {
  const path = url.pathname
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (!SHOWN_AS_IMAGE.test(name) && name.split('.')[0]?.toLowerCase() === sha256) {
    url.pathname = `${path.slice(0, -name.length)}${sha256}${IMAGE_EXTENSION}`
  }
  return url
}
