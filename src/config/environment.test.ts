import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { CONFIG_ENV_KEYS, configWarnings, loadConfig } from '@/config/environment.js'

const privateKeyHex = '01'.repeat(32)

describe('loadConfig', () => {
  it('default値とoptional serviceを型付けする', () => {
    const config = loadConfig({ PRIVATE_KEY_HEX: privateKeyHex })

    assert.equal(config.relayUrl, 'wss://yabu.me')
    assert.equal(config.meilisearch.host, 'http://meilisearch:7700')
    assert.equal(config.meilisearch.index, 'events')
    assert.equal(config.redisUrl, undefined)
    assert.equal(config.timezone, 'Asia/Tokyo')
  })

  it('秘密鍵が欠けている場合は起動前に失敗する', () => {
    assert.throws(() => loadConfig({}), /PRIVATE_KEY_HEX/)
  })

  it('relay URLのprotocolを検証する', () => {
    assert.throws(
      () => loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, RELAY_URL: 'https://example.com' }),
      /protocol/
    )
  })

  it('optional URLの空文字をundefinedとして扱う', () => {
    const config = loadConfig({
      PRIVATE_KEY_HEX: privateKeyHex,
      REDIS_URL: '',
      HEALTHCHECK_URL: ' ',
    })

    assert.equal(config.redisUrl, undefined)
    assert.equal(config.healthcheckUrl, undefined)
  })

  it('state保存先とJSONの空文字は既定値に戻し、一時DBは拒否する', () => {
    const config = loadConfig({
      PRIVATE_KEY_HEX: privateKeyHex,
      STATE_DB_FILE: '',
      MEMORY_FILE: ' ',
    })
    assert.equal(config.stateDbFile, './memory.sqlite')
    assert.equal(config.memoryFile, './memory.json')

    const withSpaces = loadConfig({
      PRIVATE_KEY_HEX: privateKeyHex,
      STATE_DB_FILE: './state.sqlite ',
      MEMORY_FILE: ' ./memory.json ',
    })
    assert.equal(withSpaces.stateDbFile, './state.sqlite ')
    assert.equal(withSpaces.memoryFile, ' ./memory.json ')

    for (const value of [':memory:', 'file::memory:', 'file:memory.sqlite?mode=memory']) {
      assert.throws(
        () => loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, STATE_DB_FILE: value }),
        /STATE_DB_FILE/
      )
    }
  })

  it('MEILISEARCH_API_KEYが無ければ起動時の警告に出す', () => {
    const withoutKey = loadConfig({ PRIVATE_KEY_HEX: privateKeyHex })
    assert.match(configWarnings(withoutKey).join('\n'), /MEILISEARCH_API_KEY/)

    const withKey = loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, MEILISEARCH_API_KEY: 'key' })
    assert.deepEqual(configWarnings(withKey), [])
  })

  it('sample.envに全config keyが記載されている', () => {
    const sample = readFileSync(new URL('../../sample.env', import.meta.url), 'utf8')
    const keys = sample
      .split(/\r?\n/)
      .map((line) => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1])
      .filter((key): key is string => key !== undefined)

    assert.deepEqual(new Set(keys), new Set(CONFIG_ENV_KEYS))
  })
})
