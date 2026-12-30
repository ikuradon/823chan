import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'

import { dispatchCommands } from '@/core/dispatcher.js'
import {
  createDefaultSystemState,
  createDefaultUserState,
  normalizeSystemState,
  type Reminder,
} from '@/core/state.js'
import { createReminderCommands } from '@/features/reminder/commands.js'

const NOW = new Date('2026-07-25T00:00:00+09:00')
const ACCEPTED = '2026-07-26 07:00になったらお知らせします！'
const FAILED = '正しく処理できませんでした…'

describe('reminder command', () => {
  it('答える前に保存する', async () => {
    const { ask, saves } = harness()
    assert.equal(await ask('remind tomorrow 7:00'), ACCEPTED)
    assert.deepEqual(saves, [1])
    await ask('remind list')
    assert.deepEqual(saves, [1])
    assert.match(await ask(`remind del ${'00'.repeat(32)}`), /全て削除しました！$/)
    assert.deepEqual(saves, [1, 0])
  })

  it('保存できなければ予定を元に戻し、失敗と答える', async () => {
    const { ask, system, failSaving } = harness()
    failSaving()
    assert.equal(await ask('remind tomorrow 7:00'), FAILED)
    assert.deepEqual(system.reminderList, [])
  })

  it('1人20件まで受け付け、ほかの人の分には影響しない', async () => {
    const { ask, system } = harness()
    system.reminderList = reminders(20, () => 'author')
    assert.equal(
      await ask('remind tomorrow 7:00'),
      'リマインダは1人20件までです…\n「remind list」で確認して、いらないものを「remind del」で消してください！'
    )
    assert.equal(system.reminderList.length, 20)
    assert.equal(await ask('remind tomorrow 7:00', 'other'), ACCEPTED)
    // 日時を読めないときの答えは変わらない
    assert.equal(await ask('remind なにか'), FAILED)
  })

  it('全体で2000件まで受け付ける', async () => {
    const { ask, system } = harness()
    system.reminderList = reminders(2_000, (index) => `user-${index}`)
    assert.equal(await ask('remind tomorrow 7:00'), 'リマインダがいっぱいで登録できませんでした…')
    system.reminderList = system.reminderList.slice(1)
    assert.equal(await ask('remind tomorrow 7:00'), ACCEPTED)
  })

  it('文は見た目で200文字まで受け付け、長ければ切らずに断る', async () => {
    const { ask, system, saves } = harness()
    const refused = 'リマインダの文は200文字までです…\n短くしてからもう一度試してください！'
    for (const character of ['あ', '🎉', '👨‍👩‍👧', '👍🏽', '🇯🇵', 'か゚']) {
      const text = character.repeat(200)
      assert.equal(await ask(`remind tomorrow 7:00!!!${text}`), ACCEPTED)
      assert.equal(system.reminderList.at(-1)?.content, text)
      assert.equal(await ask(`remind tomorrow 7:00!!!${text}${character}`), refused)
    }
    assert.equal(system.reminderList.length, 6)
    assert.equal(saves.length, 6)
    // 日時を読めないときの答えは変わらない
    assert.equal(await ask(`remind なにか!!!${'あ'.repeat(201)}`), FAILED)
  })

  it('上限を超えて保存されている予定も、読み込みで減らさない', async () => {
    const stored = reminders(2_500, () => 'author')
    stored[0]!.content = 'あ'.repeat(5_000)
    const system = normalizeSystemState({ reminderList: stored })
    assert.deepEqual(system.reminderList, stored)
  })

  it('IDを読めないとき、errorに入力された文を入れない', async () => {
    const { ask } = harness()
    for (const id of ['秘密の文', `note1${'q'.repeat(58)}`]) {
      await assert.rejects(ask(`remind del ${id}`), { message: 'note IDの形式が不正です' })
    }
  })
})

function reminders(count: number, pubkey: (index: number) => string): Reminder[] {
  return Array.from({ length: count }, (_, index) => ({
    remindAt: NOW.getTime() + 1_000,
    eventId: '11'.repeat(32),
    eventPubkey: pubkey(index),
    eventKind: 1,
    eventTags: [],
    content: '',
  }))
}

function harness() {
  const system = createDefaultSystemState()
  const saves: number[] = []
  let failing = false
  const commands = createReminderCommands({
    logger: { info: () => undefined, error: () => undefined },
  })
  return {
    system,
    saves,
    failSaving: () => {
      failing = true
    },
    ask: async (content: string, pubkey = 'author') => {
      const replies: string[] = []
      const event: Event = {
        id: '00'.repeat(32),
        pubkey,
        kind: 1,
        content,
        tags: [],
        created_at: 0,
        sig: '',
      }
      await dispatchCommands(commands, {
        event,
        system,
        user: createDefaultUserState(),
        clock: { now: () => NOW, unixTime: () => NOW.getTime() / 1_000 },
        random: { next: () => 0 },
        reply: async (reply) => {
          replies.push(reply)
        },
        react: async () => undefined,
        requestShutdown: () => undefined,
        saveState: () => {
          if (failing) throw new Error('disk full')
          saves.push(system.reminderList.length)
        },
      })
      return replies.join('\n---\n')
    },
  }
}
