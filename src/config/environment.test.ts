import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { CONFIG_ENV_KEYS, configWarnings, loadConfig } from '@/config/environment.js'

const privateKeyHex = '01'.repeat(32)

describe('loadConfig', () => {
  it('default値とoptional serviceを型付けする', () => {
    const config = loadConfig({ PRIVATE_KEY_HEX: privateKeyHex })

    assert.equal(config.relayUrl, 'wss://yabu.me')
    assert.equal(config.searchApiUrl, 'https://search.yabu.me')
    assert.equal(config.blossomServerUrl, 'https://yabu.me')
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

  it('検索serviceのURLを検証し、旧MEILISEARCH_*が残っていれば起動時の警告に出す', () => {
    const current = loadConfig({
      PRIVATE_KEY_HEX: privateKeyHex,
      FORGOTTEN_LIST_KEY: '0a'.repeat(32),
      SEARCH_API_URL: 'http://localhost:8080/',
      MEILISEARCH_INDEX: ' ',
    })
    assert.equal(current.searchApiUrl, 'http://localhost:8080')
    assert.deepEqual(configWarnings(current), [])

    assert.throws(
      () => loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, SEARCH_API_URL: 'wss://search.yabu.me' }),
      /SEARCH_API_URL/
    )

    const legacy = loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, MEILISEARCH_API_KEY: 'key' })
    assert.match(configWarnings(legacy).join('\n'), /MEILISEARCH_API_KEY は使われなくなりました/)
  })

  it('Blossom serverのURLを検証し、旧CHEVERETO_*が残っていれば起動時の警告に出す', () => {
    const current = loadConfig({
      PRIVATE_KEY_HEX: privateKeyHex,
      FORGOTTEN_LIST_KEY: '0a'.repeat(32),
      BLOSSOM_SERVER_URL: 'http://localhost:3000/',
      CHEVERETO_BASE_URL: ' ',
    })
    assert.equal(current.blossomServerUrl, 'http://localhost:3000')
    assert.deepEqual(configWarnings(current), [])

    const empty = loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, BLOSSOM_SERVER_URL: ' ' })
    assert.equal(empty.blossomServerUrl, 'https://yabu.me')
    for (const value of ['wss://yabu.me', 'yabu.me']) {
      assert.throws(
        () => loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, BLOSSOM_SERVER_URL: value }),
        /BLOSSOM_SERVER_URL/
      )
    }

    const legacy = loadConfig({
      PRIVATE_KEY_HEX: privateKeyHex,
      CHEVERETO_BASE_URL: 'not a url',
      CHEVERETO_API_KEY: 'old-secret',
    })
    const warnings = configWarnings(legacy).join('\n')
    assert.match(warnings, /CHEVERETO_BASE_URL、CHEVERETO_API_KEY は使われなくなりました/)
    assert.doesNotMatch(warnings, /old-secret/)
  })

  it('頼んだ人の名簿は、既定でstateと同じ場所に置き、鍵がなければ1度知らせる', () => {
    const load = (env: NodeJS.ProcessEnv) => loadConfig({ PRIVATE_KEY_HEX: privateKeyHex, ...env })
    const without = load({ STATE_DB_FILE: './data/state.sqlite', FORGOTTEN_LIST_KEY: ' ' })
    assert.equal(without.forgottenListFile, 'data/forgotten.jsonl')
    assert.deepEqual([without.forgottenListKey, without.backupKeptDays], [undefined, undefined])
    assert.equal(configWarnings(without).length, 1)
    assert.match(configWarnings(without)[0] ?? '', /FORGOTTEN_LIST_KEY/)

    const key = '0a'.repeat(32)
    const current = load({
      FORGOTTEN_LIST_KEY: key,
      FORGOTTEN_LIST_FILE: './list',
      BACKUP_KEPT_DAYS: '15',
    })
    assert.deepEqual(
      [current.forgottenListFile, current.forgottenListKey, current.backupKeptDays],
      ['./list', key, 15]
    )
    assert.deepEqual(configWarnings(current), [])

    assert.throws(() => load({ FORGOTTEN_LIST_KEY: 'short' }), /FORGOTTEN_LIST_KEY/)
    for (const value of ['0', '-1', '1.5', '366', 'on']) {
      assert.throws(() => load({ BACKUP_KEPT_DAYS: value }), /BACKUP_KEPT_DAYS/)
    }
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
