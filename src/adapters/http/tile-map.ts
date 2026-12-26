import { isAxiosError, type AxiosInstance } from 'axios'
import sharp from 'sharp'

import { TimedCache } from '@/adapters/http/timed-cache.js'

export interface TileLayer {
  /** `{z}` `{x}` `{y}` を含むURL。 */
  url: string
  /** このlayerのtileを取るzoom。地図のzoomより小さければ拡大して重ねる。 */
  zoom?: number
  /** 欠けた画像を出すと誤解を招くlayer。1枚でも取れなければ失敗にする。 */
  required?: boolean
  /** 1が不透明。下の地図の文字を読めるようにする。 */
  opacity?: number
}

const TILE_SIZE = 256
const MAP_SIZE = 1024
const CONCURRENCY = 8
const TILE_LIFETIME = 24 * 60 * 60_000

/** 地図tileを重ねた1024x1024のwebpを作る。 */
export class TileMap {
  /** 時刻はtileのURLに入っているので、同じURLの内容は変わらない。 */
  private readonly tiles: TimedCache<Buffer>

  constructor(
    private readonly http: AxiosInstance,
    now?: () => number
  ) {
    this.tiles = new TimedCache(300, now)
  }

  async render(
    [longitude, latitude]: readonly [number, number],
    zoom: number,
    layers: readonly TileLayer[],
    /** 右下に載せる出典のSVG。 */
    credit: string
  ): Promise<Buffer> {
    const latitudeRadians = (latitude * Math.PI) / 180
    const worldSize = TILE_SIZE * 2 ** zoom
    const left = ((longitude + 180) / 360) * worldSize - MAP_SIZE / 2
    const top =
      ((1 - Math.log(Math.tan(latitudeRadians) + 1 / Math.cos(latitudeRadians)) / Math.PI) / 2) *
        worldSize -
      MAP_SIZE / 2

    const placements = layers.flatMap((layer) => {
      const layerZoom = layer.zoom ?? zoom
      const size = TILE_SIZE * 2 ** (zoom - layerZoom)
      return range(top, size).flatMap((y) =>
        range(left, size).map((x) => ({
          url: layer.url
            .replace('{z}', `${layerZoom}`)
            .replace('{x}', `${x}`)
            .replace('{y}', `${y}`),
          required: layer.required === true,
          opacity: layer.opacity ?? 1,
          size,
          left: Math.round(x * size - left),
          top: Math.round(y * size - top),
        }))
      )
    })

    const images: { input: Buffer; left: number; top: number }[] = []
    const queue = placements.entries()
    const work = async () => {
      for (const [index, { url, required, opacity, size, left, top }] of queue) {
        const tile = await this.fetchTile(url).catch((error: unknown) => {
          if (required) throw new Error(`地図tileを取得できませんでした: ${url}`, { cause: error })
          return null
        })
        if (tile !== null) {
          const image = sharp(tile)
          if (size !== TILE_SIZE) image.resize(size, size)
          if (opacity < 1) image.ensureAlpha().linear([1, 1, 1, opacity], [0, 0, 0, 0])
          const input = size === TILE_SIZE && opacity === 1 ? tile : await image.png().toBuffer()
          images[index] = { input, left, top }
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, work))

    return sharp({
      create: {
        width: MAP_SIZE,
        height: MAP_SIZE,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite([
        ...images.filter((image) => image !== undefined),
        { input: Buffer.from(credit), gravity: 'southeast' },
      ])
      .webp()
      .toBuffer()
  }

  private fetchTile(url: string): Promise<Buffer> {
    return this.tiles.get(url, TILE_LIFETIME, async () => {
      const load = () => this.http.get<ArrayBuffer>(url, { responseType: 'arraybuffer' })
      const response = await load().catch((error: unknown) => {
        // 4xxは繰り返しても同じ。それ以外は1回だけやり直す
        if (isAxiosError(error) && (error.response?.status ?? 500) < 500) throw error
        return load()
      })
      const tile = Buffer.from(response.data)
      // 200で返る障害時のHTMLなどをcacheしない
      await sharp(tile).metadata()
      return tile
    })
  }
}

/** 地図の端 `start` から見える範囲にかかるtileの番号。 */
function range(start: number, size: number): number[] {
  const first = Math.floor(start / size)
  const last = Math.ceil((start + MAP_SIZE) / size) - 1
  return Array.from({ length: last - first + 1 }, (_, index) => first + index)
}
