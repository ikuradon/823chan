import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, describe, it } from 'node:test'
import { inspect } from 'node:util'
import type { Event } from 'nostr-tools/core'
import { getPublicKey, verifyEvent } from 'nostr-tools/pure'

import { createHttpClient } from '@/adapters/http/client.js'
import { ImageHost } from '@/adapters/http/image-host.js'
import { EventFactory } from '@/nostr/event-factory.js'

const privateKey = new Uint8Array(32).fill(1)
const now = 1_800_000_000
const signer = new EventFactory(privateKey, {
  now: () => new Date(now * 1000),
  unixTime: () => now,
})
const image = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0xfe, 0x0a])
const sha256 = createHash('sha256').update(image).digest('hex')

interface ReceivedRequest {
  method?: string
  url?: string
  headers: IncomingMessage['headers']
  body: Buffer
}

describe('ImageHost', () => {
  const closers: (() => void)[] = []
  after(() => {
    for (const close of closers) close()
  })

  /** 127.0.0.1の一時serverにuploadし、受け取ったrequestと結果を返す。 */
  async function serve(
    respond: (response: ServerResponse) => void
  ): Promise<{ baseUrl: string; requests: ReceivedRequest[] }> {
    const requests: ReceivedRequest[] = []
    const server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const { method, url, headers } = request
        requests.push({ method, url, headers, body: Buffer.concat(chunks) })
        respond(response)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closers.push(() => {
      server.closeAllConnections()
      server.close()
    })
    return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests }
  }

  function json(status: number, body: unknown, headers: Record<string, string> = {}) {
    return (response: ServerResponse) => {
      response.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      response.end(JSON.stringify(body))
    }
  }

  async function uploadTo(respond: (response: ServerResponse) => void, timeout?: number) {
    const { baseUrl, requests } = await serve(respond)
    const host = new ImageHost(createHttpClient(), baseUrl, signer, timeout)
    return { result: host.upload('radar-1', image), requests }
  }

  it('署名したtokenとraw bytesをPUT /uploadへ送る', async () => {
    const url = `https://share.example/${sha256}.webp`
    const { result, requests } = await uploadTo(json(201, { url, sha256 }))
    assert.equal(await result, url)

    assert.equal(requests.length, 1)
    const request = requests[0]
    assert.ok(request)
    assert.equal(request.method, 'PUT')
    assert.equal(request.url, '/upload')
    assert.deepEqual(request.body, image)
    assert.equal(request.headers['content-type'], 'image/webp')
    assert.equal(request.headers['content-length'], String(image.length))
    assert.equal(request.headers['transfer-encoding'], undefined)

    const authorization = request.headers.authorization ?? ''
    assert.match(authorization, /^Nostr [A-Za-z0-9_-]+$/)
    const event = JSON.parse(
      Buffer.from(authorization.slice('Nostr '.length), 'base64url').toString()
    ) as Event
    assert.equal(verifyEvent(event), true)
    assert.equal(event.pubkey, getPublicKey(privateKey))
    assert.equal(event.kind, 24242)
    assert.equal(event.created_at, now)
    assert.equal(event.content, 'Upload radar-1.webp')
    assert.deepEqual(event.tags.slice(0, 4), [
      ['t', 'upload'],
      ['x', sha256],
      ['expiration', String(now + 300)],
      ['server', '127.0.0.1'],
    ])
  })

  it('同じ画像を同じ秒に送っても別のtokenになる', () => {
    const first = signer.blossomUpload('Upload', sha256, 'blossom.example')
    const second = signer.blossomUpload('Upload', sha256, 'blossom.example')
    assert.notEqual(first.id, second.id)
  })

  it('既存のblob（200）も成功とし、画像の拡張子がないURLには付ける', async () => {
    const cases = [
      [`https://cdn.example/${sha256}.png`, `https://cdn.example/${sha256}.png`],
      [`https://cdn.example/${sha256}`, `https://cdn.example/${sha256}.webp`],
      [`https://cdn.example/a/${sha256}.bin?v=1`, `https://cdn.example/a/${sha256}.webp?v=1`],
      // sha256のpathでなければ拡張子を足すと別のURLになりうるので、そのまま使う
      ['https://cdn.example/blob/1', 'https://cdn.example/blob/1'],
    ]
    for (const [url, expected] of cases) {
      const { result } = await uploadTo(json(200, { url, sha256 }))
      assert.equal(await result, expected)
    }
  })

  it('不正なdescriptorを拒否する', async () => {
    const url = `https://cdn.example/${sha256}.webp`
    const cases: [unknown, RegExp][] = [
      [{ url, sha256: '00'.repeat(32) }, /sha256が送った画像と一致しません/],
      [{ url: 'javascript:alert(1)', sha256 }, /URLが不正/],
      [{ url: '/relative.webp', sha256 }, /URLが不正/],
      [{ url: 1, sha256 }, /URLが不正/],
      [{ url }, /形式が不正/],
      ['not a descriptor', /形式が不正/],
    ]
    for (const [body, expected] of cases) {
      const { result } = await uploadTo(json(200, body))
      await assert.rejects(result, expected)
    }
  })

  it('拒否されたらstatusとX-Reasonを伝え、tokenや鍵は含めない', async () => {
    const { result, requests } = await uploadTo(
      json(403, {}, { 'X-Reason': 'public uploads not allowed' })
    )
    const error = await result.then(
      () => assert.fail('拒否されるはずです'),
      (reason: unknown) => reason
    )
    const logged = inspect(error, { depth: 10, showHidden: true })
    assert.match(logged, /status: 403, X-Reason: public uploads not allowed/)
    const authorization = requests[0]?.headers.authorization ?? assert.fail('tokenがありません')
    assert.equal(logged.includes(authorization.slice('Nostr '.length)), false)
    assert.equal(logged.includes(Buffer.from(privateKey).toString('hex')), false)
    assert.equal(requests.length, 1)
  })

  it('200／201以外の応答とredirectを成功にしない', async () => {
    const other = await serve(json(200, { url: `https://cdn.example/${sha256}.webp`, sha256 }))
    const redirected = await uploadTo(json(307, {}, { Location: `${other.baseUrl}/upload` }))
    await assert.rejects(redirected.result, /status: 307/)
    assert.equal(other.requests.length, 0)

    const accepted = await uploadTo(json(202, { url: 'https://cdn.example/a.webp', sha256 }))
    await assert.rejects(accepted.result, /status: 202/)
  })

  it('応答がない、または少しずつしか届かないserverをtimeoutで打ち切る', async () => {
    const silent = await uploadTo(() => undefined, 200)
    await assert.rejects(silent.result, /timeout/)

    const slow = await uploadTo((response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      const timer = setInterval(() => response.write(' '), 20)
      response.on('close', () => clearInterval(timer))
    }, 200)
    await assert.rejects(slow.result, /timeout/)
  })

  it('接続できないserverを区別して伝える', async () => {
    const host = new ImageHost(createHttpClient(), 'http://127.0.0.1:1', signer)
    await assert.rejects(host.upload('radar-1', image), /接続できませんでした \(ECONNREFUSED\)/)
  })
})
