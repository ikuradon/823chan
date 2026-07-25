import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  createDefaultSystemState,
  createDefaultUserState,
  normalizeSystemState,
  normalizeUserState,
} from '@/core/state.js'

describe('state normalization', () => {
  it('空のsystem dataへ安全なdefault値を補う', () => {
    assert.deepEqual(normalizeSystemState({}), createDefaultSystemState())
  })

  it('legacy version 0を現行schemaへmigrationする', () => {
    assert.equal(normalizeSystemState({ statusTimer: 10 }).schemaVersion, 1)
  })

  it('legacy reminderの欠損fieldを補う', () => {
    const state = normalizeSystemState({
      reminderList: [
        {
          remindAt: 123,
          eventId: 'id',
          eventPubkey: 'pubkey',
        },
      ],
    })

    assert.deepEqual(state.reminderList, [
      {
        remindAt: 123,
        eventId: 'id',
        eventPubkey: 'pubkey',
        eventKind: 1,
        eventTags: [],
        content: '',
      },
    ])
  })

  it('既存user dataを維持して欠損timerを補う', () => {
    assert.deepEqual(normalizeUserState({ counter: 4 }), {
      ...createDefaultUserState(),
      counter: 4,
    })
  })

  it('不正なfieldをdefault値へ戻す', () => {
    assert.deepEqual(
      normalizeUserState({
        counter: Number.NaN,
        failedTimer: '123',
        loginBonus: [],
      }),
      createDefaultUserState()
    )
  })

  it('未来のschema versionを拒否する', () => {
    assert.throws(() => normalizeSystemState({ schemaVersion: 2 }), /未対応/)
  })
})
