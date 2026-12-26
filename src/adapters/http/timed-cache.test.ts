import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { TimedCache } from '@/adapters/http/timed-cache.js'

describe('TimedCache', () => {
  it('期限まで再利用し、取得中のものは共有する', async () => {
    let now = 0
    let calls = 0
    const cache = new TimedCache<number>(10, () => now)
    const load = async () => (calls += 1)
    assert.deepEqual(
      await Promise.all([cache.get('a', 100, load), cache.get('a', 100, load)]),
      [1, 1]
    )
    now = 99
    assert.equal(await cache.get('a', 100, load), 1)
    now = 100
    assert.equal(await cache.get('a', 100, load), 2)
  })

  it('失敗は残さず、件数を超えたら古いものから捨てる', async () => {
    const cache = new TimedCache<string>(2, () => 0)
    await assert.rejects(cache.get('a', 100, async () => Promise.reject(new Error('失敗'))))
    assert.equal(await cache.get('a', 100, async () => 'a1'), 'a1')
    await cache.get('b', 100, async () => 'b1')
    await cache.get('c', 100, async () => 'c1')
    assert.equal(await cache.get('c', 100, async () => 'c2'), 'c1')
    assert.equal(await cache.get('a', 100, async () => 'a2'), 'a2')
  })
})
