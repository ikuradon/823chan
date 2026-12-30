import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Event } from 'nostr-tools/core'
import * as nip19 from 'nostr-tools/nip19'

import { dispatchCommands } from '@/core/dispatcher.js'
import {
  createDefaultSystemState,
  createDefaultUserState,
  normalizeSystemState,
  type Reminder,
} from '@/core/state.js'
import { createReminderCommands } from '@/features/reminder/commands.js'

const NOW = new Date('2026-07-25T00:00:00+09:00')
const ACCEPTED = '2026-07-26(日) 07:00になったらお知らせします！'
const FAILED = '正しく処理できませんでした…'
const UNREADABLE =
  'いつなのか読み取れませんでした…\n「remind 明日の7時!!!ゴミ出し」や「remind 10分後 ラーメン」のように書いてください！'

const NEVENT = nip19.neventEncode({ id: '00'.repeat(32), relays: ['wss://relay.example'] })

describe('reminder command', () => {
  it('答える前に保存する', async () => {
    const { ask, saves } = harness()
    assert.equal(await ask('remind tomorrow 7:00'), ACCEPTED)
    assert.deepEqual(saves, [1])
    await ask('remind list')
    assert.deepEqual(saves, [1])
    assert.match(await ask(`remind del nostr:${NEVENT}`), /全て削除しました！$/)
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
    assert.equal(await ask('remind なにか'), UNREADABLE)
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
    assert.equal(await ask(`remind なにか!!!${'あ'.repeat(201)}`), UNREADABLE)
  })

  it('上限を超えて保存されている予定も、読み込みで減らさない', async () => {
    const stored = reminders(2_500, () => 'author')
    stored[0]!.content = 'あ'.repeat(5_000)
    const system = normalizeSystemState({ reminderList: stored })
    assert.deepEqual(system.reminderList, stored)
  })

  it('削除は、note・nevent・hexのIDで受け付ける', async () => {
    for (const id of [
      '00'.repeat(32),
      nip19.noteEncode('00'.repeat(32)),
      NEVENT,
      `nostr:${NEVENT}`,
    ]) {
      const { ask, system } = harness()
      await ask('remind tomorrow 7:00')
      assert.match(await ask(`remind del ${id}`), /全て削除しました！$/)
      assert.deepEqual(system.reminderList, [])
    }
  })

  it('見つからないIDと読めないIDには、入力された文を返さずに答える', async () => {
    const { ask, saves } = harness()
    await ask('remind tomorrow 7:00', 'other')
    // ほかの人の予定は消せず、あることも分からない
    for (const id of [NEVENT, '11'.repeat(32)]) {
      assert.match(
        await ask(`remind del ${id}`),
        /^そのノートに、あなたのリマインダは見つかりません/
      )
    }
    for (const id of ['秘密の文', `note1${'q'.repeat(58)}`, nip19.npubEncode('11'.repeat(32))]) {
      const answer = await ask(`remind del ${id}`)
      assert.match(answer, /^どのリマインダか読み取れませんでした/)
      assert.ok(!answer.includes(id))
    }
    assert.deepEqual(saves, [1])
  })

  it('過ぎた時刻と、午前か午後か分からない時刻は、登録せずに理由を答える', async () => {
    const { ask, system } = harness()
    assert.equal(
      await ask('remind 7月24日 9:00'),
      '2026-07-24(金) 09:00 はもう過ぎています…\nこれから来る日時で書いてください！'
    )
    assert.equal(
      await ask('remind 明日の3時'),
      '3時が午前か午後か分かりませんでした…\n「午前3時」や「15時」のように書いてください！'
    )
    assert.deepEqual(system.reminderList, [])
  })

  it('秘密鍵が書いてあれば、保存も返信もせずに知らせる', async () => {
    const { ask, system } = harness()
    const secret = nip19.nsecEncode(new Uint8Array(32).fill(1))
    for (const text of [
      `remind tomorrow 7:00!!!${secret}`,
      `remind 10分後 ${secret.toUpperCase()}`,
      `remind del ${secret}`,
      // ほかの行に書いてあるとき
      `remind tomorrow 7:00!!!ゴミ出し\n${secret}`,
      `remind 10分後 ラーメン\n\nメモ nostr:${secret}`,
      `${secret}\nremind 10分後 ラーメン`,
      `10分後に教えて ラーメン\n${secret}`,
      // 見えない文字がはさまっているとき
      `remind 10分後 ${[...secret].join('\u200b')}`,
      `remind 毎日8時 ${[...secret].join('\ufe0f')}`,
    ]) {
      const answer = await ask(text)
      assert.match(answer, /^それは秘密鍵\(nsec\)みたいです/)
      assert.ok(!answer.toLowerCase().includes('nsec1'))
    }
    assert.deepEqual(system.reminderList, [])
  })

  it('「に教えて」は、remindがなくても受け付ける', async () => {
    const { ask, system } = harness()
    assert.equal(
      await ask('nostr:npub1qqqqqqqq やぶみちゃん、10分後に教えて ラーメン'),
      '2026-07-25(土) 00:10になったらお知らせします！'
    )
    assert.equal(await ask('明日の7時に知らせてください\nゴミ出し'), ACCEPTED)
    assert.deepEqual(
      system.reminderList.map(({ content }) => content),
      ['ラーメン', 'ゴミ出し']
    )
    // 両方の書き方でも1件だけ
    await ask('remind 明日の7時に教えて 燃えるゴミ')
    assert.equal(system.reminderList.length, 3)
  })
})

describe('くり返しのリマインダ', () => {
  const [MONDAY, WEEKDAYS] = ['remind 毎週月曜の8時 ゴミ出し', '平日の7時に教えて 起きる']

  it('登録し、一覧に出し、削除できる', async () => {
    const { ask, saves, system, user } = harness()
    assert.equal(
      await ask(MONDAY),
      '毎週月曜 08:00 にお知らせします！\n次は 2026-07-27(月) 08:00 です。\n' +
        '3か月お話がなければ止まります。やめるときは「remind list」から消せます！'
    )
    assert.match(await ask(WEEKDAYS), /^平日 07:00 にお知らせします！/)
    assert.deepEqual(
      system.repeats.map(({ content }) => content),
      ['ゴミ出し', '起きる']
    )
    assert.equal(user.person?.lastTalkAt, NOW.getTime() / 1_000)
    assert.match(
      await ask('remind list'),
      /\n毎週月曜 08:00 \(次は 2026-07-27 08:00\) => nostr:note1/
    )
    assert.doesNotMatch(await ask('remind list', 'other'), /note1/)
    assert.match(await ask(`remind del ${'00'.repeat(32)}`, 'other'), /見つかりませんでした/)
    assert.match(await ask(`remind del ${'00'.repeat(32)}`), /全て削除しました！$/)
    assert.deepEqual([system.repeats, saves.length], [[], 3])
  })

  it('1人5件、全体で300件まで。1回だけのリマインダとは別に数える', async () => {
    const { ask, system } = harness()
    system.reminderList = reminders(20, () => 'author')
    for (let index = 0; index < 5; index += 1) await ask(MONDAY)
    assert.match(await ask(MONDAY), /^くり返しのリマインダは1人5件までです/)
    assert.equal(system.repeats.length, 5)
    system.repeats = Array.from({ length: 300 }, () => system.repeats[0]!)
    assert.match(await ask(MONDAY, 'other'), /^くり返しのリマインダがいっぱい/)
  })

  it('保存できなければ、元に戻す', async () => {
    const { ask, failSaving, system, user } = harness()
    failSaving()
    assert.equal(await ask(MONDAY), FAILED)
    assert.deepEqual([system.repeats, user.person], [[], undefined])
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
  const user = createDefaultUserState()
  let failing = false
  const commands = createReminderCommands({
    logger: { info: () => undefined, error: () => undefined },
  })
  return {
    system,
    user,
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
        user: pubkey === 'author' ? user : createDefaultUserState(),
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
