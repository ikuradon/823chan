import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as nip19 from 'nostr-tools/nip19'

import type { CommandContext, CommandDefinition } from '@/core/command.js'
import { dispatchCommands } from '@/core/dispatcher.js'
import type { PersonalDataSource } from '@/core/personal-data.js'
import { createDefaultSystemState, createDefaultUserState } from '@/core/state.js'
import { BUNDLED_HOLIDAYS } from '@/data/holidays.js'
import { createAccessPersonalData } from '@/features/access/commands.js'
import { basicPersonalData, createBasicCommands } from '@/features/basic/commands.js'
import { createCalendarCommands } from '@/features/calendar/commands.js'
import { createChoiceCommands } from '@/features/choice/commands.js'
import { createEntryCommands, entryPersonalData } from '@/features/entries/commands.js'
import { createNostrIdCommands } from '@/features/nostr-id/commands.js'
import {
  createPersonalDataCommands,
  type PersonalDataDependencies,
} from '@/features/personal-data/commands.js'
import { reminderPersonalData } from '@/features/reminder/commands.js'

const ID = '01'.repeat(32)
const PUBKEY = '02'.repeat(32)

async function ask(
  commands: readonly CommandDefinition[],
  content: string,
  overrides: Partial<CommandContext> = {}
): Promise<string> {
  const replies: string[] = []
  const now = new Date('2026-12-31T12:00:00')
  await dispatchCommands(commands, {
    event: { id: ID, pubkey: PUBKEY, kind: 1, content, tags: [], created_at: 0, sig: '' },
    system: createDefaultSystemState(),
    user: createDefaultUserState(),
    clock: { now: () => now, unixTime: () => Math.floor(now.getTime() / 1_000) },
    random: { next: () => 0 },
    reply: async (reply) => {
      replies.push(reply)
    },
    react: async () => undefined,
    requestShutdown: () => undefined,
    saveState: () => undefined,
    ...overrides,
  })
  return replies.join('\n---\n')
}

describe('選んで、順番', () => {
  const commands = createChoiceCommands()

  it('候補から1つ選び、順番を決める', async () => {
    const last = { random: { next: () => 0.99 } }
    assert.equal(await ask(commands, '選んで ラーメン カレー 寿司'), 'ラーメンがいいと思います！')
    assert.equal(await ask(commands, '選んで ラーメン カレー 寿司', last), '寿司がいいと思います！')
    assert.equal(await ask(commands, '順番 A B C'), 'B → C → A です！')
    assert.equal(await ask(commands, '順番 A　B、C', last), 'A → B → C です！')
  })

  it('どの順番も同じくらい出る', async () => {
    const counts = new Map<string, number>()
    for (let index = 0; index < 6_000; index += 1) {
      const answer = await ask(commands, '順番 A B C', { random: { next: Math.random } })
      counts.set(answer, (counts.get(answer) ?? 0) + 1)
    }
    assert.equal(counts.size, 6)
    for (const count of counts.values()) assert.ok(count > 800 && count < 1_200, `${count}`)
  })

  it('候補は20個、30文字までで、link・ID・#を除く', async () => {
    const letters = (count: number) => Array.from({ length: count }, (_, i) => `c${i}`).join(' ')
    assert.equal(await ask(commands, `選んで ${letters(20)}`), 'c0がいいと思います！')
    assert.equal(await ask(commands, `選んで ${letters(21)}`), '候補は20個までです…')
    assert.equal(
      await ask(commands, `選んで ${'あ'.repeat(31)} B`),
      `${'あ'.repeat(29)}…がいいと思います！`
    )
    const last = { random: { next: () => 0.99 } }
    assert.equal(
      await ask(
        commands,
        `順番 #A https://example.com/ nostr:${nip19.noteEncode(ID)} B example.com`,
        last
      ),
      'A → B → example．com です！'
    )
    const secret = nip19.nsecEncode(new Uint8Array(32).fill(1))
    const fullWidth = secret.replace(/[!-~]/g, (character) =>
      String.fromCharCode(character.charCodeAt(0) + 0xfee0)
    )
    for (const key of [secret, fullWidth, [...secret].join('\u200b')]) {
      for (const content of [`選んで A ${key}`, `順番 ${key} ${key}`]) {
        const answer = await ask(commands, content)
        assert.match(answer, /^それは秘密鍵\(nsec\)みたいです/)
        assert.ok(!answer.includes(key.slice(0, 5)))
      }
    }
    assert.equal(
      await ask(commands, '選んで A https://example.com/'),
      '候補を2つ以上書いてください！\n例: 選んで ラーメン カレー'
    )
    assert.equal(await ask(commands, '選んで ラーメン か カレー', last), 'カレーがいいと思います！')
  })

  it('linkなどを除いてから、残った候補を数える', async () => {
    const last = { random: { next: () => 0.99 } }
    const links = (count: number) => Array(count).fill('https://example.com/').join(' ')
    assert.equal(await ask(commands, `順番 ${links(21)} A B`, last), 'A → B です！')
    assert.equal(await ask(commands, `順番 A B ${links(30)}`, last), 'A → B です！')
    assert.equal(await ask(commands, `選んで A ${links(30)} B`, last), 'Bがいいと思います！')
    const letters = Array.from({ length: 20 }, (_, index) => `c${index}`)
    assert.equal(
      await ask(commands, `順番 ${letters.join(' ')} ${links(2)}`, last),
      `${letters.join(' → ')} です！`
    )
    assert.equal(
      await ask(commands, `順番 ${letters.join(' ')} ${links(2)} c20`),
      '候補は20個までです…'
    )
  })

  it('秘密鍵が別の行にあっても知らせる', async () => {
    const secret = nip19.nsecEncode(new Uint8Array(32).fill(1))
    for (const content of [`選んで A B\n${secret}`, `順番 A B\n\nメモ ${secret}`]) {
      assert.match(await ask(commands, content), /^それは秘密鍵\(nsec\)みたいです/)
    }
  })
})

describe('これなに、unixtime', () => {
  const commands = createNostrIdCommands()
  const npub = nip19.npubEncode(PUBKEY)
  const relays = ['wss://a.example', 'wss://b.example']

  it('IDに書いてあることだけを答える', async () => {
    const cases: Array<[id: string, expected: string]> = [
      [npub, `人の公開鍵(npub)です！\nhex: ${PUBKEY}`],
      [
        nip19.nprofileEncode({ pubkey: PUBKEY, relays }),
        `人の公開鍵(nprofile)です！\n${npub}\nhex: ${PUBKEY}\nヒントのリレー: 2つ`,
      ],
      [nip19.noteEncode(ID), `投稿のID(note)です！\nhex: ${ID}`],
      [
        nip19.neventEncode({ id: ID, relays, author: PUBKEY, kind: 1 }),
        `投稿のID(nevent)です！\nhex: ${ID}\n種類: kind 1\n作者: ${npub}\nヒントのリレー: 2つ`,
      ],
      [nip19.neventEncode({ id: ID }), `投稿のID(nevent)です！\nhex: ${ID}\nヒントのリレー: 0つ`],
      [
        nip19.naddrEncode({ identifier: '#タグ https://example.com', kind: 30023, pubkey: PUBKEY }),
        `書きかえられる投稿の住所(naddr)です！\n種類: kind 30023\n名前: タグ\n作者: ${npub}\nヒントのリレー: 0つ`,
      ],
      [
        `note1${'q'.repeat(58)}`,
        'IDを読み取れませんでした…\n途中で切れていないか確かめてください！',
      ],
    ]
    for (const [id, expected] of cases) {
      for (const content of [
        `これなに ${id}`,
        `これなに？nostr:${id}`,
        `nostr:${npub} これ何 nostr:${id}`,
      ]) {
        const answer = await ask(commands, content)
        assert.equal(answer, expected, content)
        assert.ok(!answer.includes('nostr:') && !answer.includes('example.com'))
      }
    }
  })

  it('秘密鍵は、読めても読めなくても繰り返さずに知らせる', async () => {
    const secret = nip19.nsecEncode(new Uint8Array(32).fill(1))
    for (const content of [
      `これなに ${secret}`,
      `これなに nostr:${secret.toUpperCase()}`,
      `これなに ${secret.slice(0, 40)}`,
      `これなに ${npub} ${secret}`,
      `これなに ${npub}\n${secret}`,
      `${secret}\nこれなに ${npub}`,
      `これなに ${[...secret].join('\u200b')}`,
      `これなに nostr:${[...secret].join('\ufe0f')}`,
    ]) {
      const answer = await ask(commands, content)
      assert.match(answer, /^それは秘密鍵\(nsec\)みたいです/)
      assert.ok(!/nsec1/i.test(answer))
    }
  })

  it('unixtimeの数を日本時間で答える', async () => {
    const basic = createBasicCommands({
      blockHeight: { getBlockHeight: async () => 1 },
      reactions: { randomEmoji: () => '' },
    })
    const cases: Array<[content: string, expected: string]> = [
      ['unixtime', '現在は1798686001です。'],
      ['unixtime 1798636800', '1798636800は 2026-12-30(水) 22:20:00 (日本時間)です！'],
      ['unixtime １７９８６３６８００', '1798636800は 2026-12-30(水) 22:20:00 (日本時間)です！'],
      [
        'unixtime 1798636800000',
        '1798636800000は 2026-12-30(水) 22:20:00 (日本時間)です！\nミリ秒として読みました！',
      ],
      ['unixtime 0', '0は 1970-01-01(木) 09:00:00 (日本時間)です！'],
      ['unixtime -1', '-1は 1970-01-01(木) 08:59:59 (日本時間)です！'],
      [
        `unixtime ${'9'.repeat(400)}`,
        'その数は日時にできませんでした…\n秒かミリ秒のUnixTimeを書いてください！',
      ],
    ]
    for (const [content, expected] of cases) assert.equal(await ask(basic, content), expected)

    for (const end of [
      '、',
      '。',
      '，',
      ',',
      '.',
      '！',
      '？',
      '、これは？',
      '」',
      ')',
      '…',
      '\nこれ',
    ]) {
      assert.equal(
        await ask(basic, `unixtime 1798636800${end}`),
        '1798636800は 2026-12-30(水) 22:20:00 (日本時間)です！',
        end
      )
    }
    for (const content of [
      '5分',
      'abc',
      '1,798,636,800',
      '1.5',
      '2026/12/31',
      '12:30',
      '1、2',
      '.5',
      '+5',
    ]) {
      assert.equal(
        await ask(basic, `unixtime ${content}`),
        '数を読み取れませんでした…\n「unixtime 1798636800」のように書いてください！',
        content
      )
    }
    // 数を書く場所に言葉がなければ、いまの時刻を答える
    for (const content of [
      'unixtime ！',
      'unixtime 🙏',
      'unixtime\nありがとう',
      `unixtime nostr:${npub}`,
      'unixtime やぶみちゃん',
      `nostr:${npub} unixtime`,
      'いまのunixtimeは？',
    ]) {
      assert.equal(await ask(basic, content), '現在は1798686001です。', content)
    }
  })
})

describe('祝日', () => {
  const commands = createCalendarCommands({ getHolidays: async () => BUNDLED_HOLIDAYS })
  const on = (date: string) => ({
    clock: { now: () => new Date(`${date}T23:30:00`), unixTime: () => 0 },
  })

  it('次の祝日と、祝日までの日数を答える', async () => {
    const source = ' (内閣府の一覧より)'
    const cases: Array<[date: string, content: string, expected: string]> = [
      ['2026-12-30', '次の祝日', `次の祝日は 2027年1月1日(金) 元日です！\nあと2日です${source}`],
      [
        '2027-01-01',
        '次の祝日は？',
        `今日は元日です！\n次の祝日は 2027年1月11日(月) 成人の日です！\nあと10日です${source}`,
      ],
      [
        '2027-03-21',
        '次の祝日',
        `今日は春分の日です！\n次の祝日は 2027年3月22日(月) 休日(振替休日など)です！\nあと1日です${source}`,
      ],
      ['2026-12-30', 'GWまであと何日', `GWは 2027年4月29日(木) からです！\nあと120日です${source}`],
      [
        '2027-04-28',
        'ゴールデンウィークまであと何日？',
        `GWは 2027年4月29日(木) からです！\nあと1日です${source}`,
      ],
      ['2027-04-30', 'GWまであと何日', 'いまがGWです！'],
      ['2027-05-05', 'GWまであと何日', 'いまがGWです！'],
      ['2026-05-06', 'GWまであと何日', 'いまがGWです！'],
      ['2026-12-30', 'お正月まであと何日', `元日は 2027年1月1日(金)です！\nあと2日です${source}`],
      ['2027-08-11', '山の日まであと何日', '今日が山の日です！'],
    ]
    for (const [date, content, expected] of cases) {
      assert.equal(await ask(commands, content, on(date)), expected, `${date} ${content}`)
    }
  })

  it('一覧にない年は、分からないと答える', async () => {
    const expected =
      '2028年からの祝日は、まだ分かりません…\n内閣府の一覧に載っているのは2027年までです！'
    for (const [date, content] of [
      ['2027-11-24', '次の祝日'],
      ['2027-08-12', '山の日まであと何日'],
      ['2027-05-06', 'GWまであと何日'],
      ['2030-01-01', '次の祝日'],
    ] as const) {
      assert.equal(await ask(commands, content, on(date)), expected)
    }
  })
})

describe('わたしのデータ', () => {
  function harness(
    options: { store?: Map<string, string>; broken?: boolean } & Pick<
      PersonalDataDependencies,
      'forgottenList' | 'backupKeptDays'
    > = {}
  ) {
    const store = options.store ?? new Map<string, string>()
    const fail = () => {
      if (options.broken) throw new Error('not connected')
    }
    const sources: PersonalDataSource[] = [
      basicPersonalData,
      reminderPersonalData,
      entryPersonalData,
      createAccessPersonalData({
        get: async (key) => {
          fail()
          return store.get(key) ?? null
        },
        set: async () => undefined,
        delete: async (keys) => {
          fail()
          for (const key of keys) store.delete(key)
        },
        keys: async () => [],
        close: async () => undefined,
      }),
    ]
    const system = createDefaultSystemState()
    const user = createDefaultUserState()
    const remind = (eventPubkey: string) => ({
      remindAt: 1,
      eventId: ID,
      eventPubkey,
      eventKind: 1,
      eventTags: [],
      content: '秘密の予定',
    })
    const other = remind('03'.repeat(32))
    system.reminderList = [remind(PUBKEY), other, remind(PUBKEY)]
    user.counter = 12
    user.loginBonus = { lastLoginTime: 1, consecutiveLoginCount: 3, totalLoginCount: 34 }
    const saves: number[] = []
    const context = { system, user, saveState: () => void saves.push(system.reminderList.length) }
    const { forgottenList, backupKeptDays } = options
    const commands = createPersonalDataCommands({
      sources,
      ...(forgottenList === undefined ? {} : { forgottenList }),
      ...(backupKeptDays === undefined ? {} : { backupKeptDays }),
      logger: { info: () => undefined, error: () => undefined },
    })
    return {
      other,
      saves,
      store,
      system,
      user,
      ask: (content: string, overrides: Partial<CommandContext> = {}) =>
        ask(commands, content, { ...context, ...overrides }),
    }
  }
  const records = () =>
    new Map([
      [`passport-${PUBKEY}`, '1'],
      [`push-${PUBKEY}-1`, '1'],
      [`push-${PUBKEY}-9735`, '0'],
      [`passport-${'03'.repeat(32)}`, '1'],
    ])

  it('種類と数だけを答える', async () => {
    const { ask: request } = harness({ store: records() })
    assert.equal(
      await request('わたしのデータ'),
      'あなたについて覚えているのは、カウント 12回、ログボ 34日、リマインダ 2件、通知の設定 2つ、許可証です！\n' +
        '消すときは「わたしを忘れて」と送ってください！'
    )
    assert.equal(
      await request('わたしのデータ', {
        system: createDefaultSystemState(),
        user: createDefaultUserState(),
        event: {
          id: ID,
          pubkey: 'new',
          kind: 1,
          content: 'わたしのデータ',
          tags: [],
          created_at: 0,
          sig: '',
        },
      }),
      'あなたについて覚えていることはありません！'
    )
  })

  it('確かめてから、本人の記録だけを消す', async () => {
    const { ask: request, other, saves, store, system, user } = harness({ store: records() })
    assert.equal(
      await request('わたしを忘れて'),
      'あなたのカウント、ログボ、リマインダ、todo、メモ、番号とお知らせ済みの印、通知の設定、許可証を全部消します！\n' +
        '許可証も終わるので、国外からは書き込めなくなります…\n' +
        '公開された投稿、動作の記録(log)、10分で消える待ち時間の記録は残ります。\n' +
        '元には戻せません！\n' +
        'よければ「わたしを忘れて はい」と送ってください！'
    )
    assert.deepEqual([user.counter, store.size, saves], [12, 4, []])

    assert.match(await request('わたしを忘れて はい'), /^全部消しました！またね👋/)
    assert.deepEqual([user.counter, user.loginBonus], [0, undefined])
    assert.deepEqual(system.reminderList, [other])
    assert.deepEqual([...store.keys()], [`passport-${'03'.repeat(32)}`])
    assert.deepEqual(saves, [1])
  })

  it('todo、メモ、くり返しも数え、全部消して、お知らせからやり直す', async () => {
    const { ask: request, system, user } = harness()
    const entryCommands = createEntryCommands({
      botPublicKey: '',
      logger: { info: () => undefined, error: () => undefined },
    })
    const add = () => ask(entryCommands, 'todo 牛乳', { system, user })
    assert.match(await add(), /だれでも読めます/)
    assert.doesNotMatch(await add(), /だれでも読めます/)
    await ask(entryCommands, 'メモ 鍵', { system, user })
    const [entry] = system.entries
    const repeat = {
      ...entry!,
      rule: { weekdays: [1] },
      hour: 8,
      minute: 0,
      nextAt: 0,
    }
    const others = { eventPubkey: '03'.repeat(32) }
    system.repeats = [repeat, { ...repeat, ...others }]
    system.entries = [...system.entries, { ...entry!, ...others }]
    assert.match(
      await request('わたしのデータ'),
      /リマインダ 2件、くり返しのリマインダ 1件、todo 2件、メモ 1件、番号とお知らせ済みの印です！/
    )
    const before = [...system.entries]
    await request('わたしを忘れて はい', {
      saveState: () => {
        throw new Error('disk full')
      },
    })
    assert.deepEqual([system.entries, user.person?.lastTodo], [before, 2])
    await request('わたしを忘れて はい')
    assert.deepEqual([system.entries.length, system.repeats.length], [1, 1])
    assert.equal(user.person, undefined)
    assert.match(await add(), /^todo 1番.*\n※ここへの投稿とわたしの答えは、だれでも読めます/)
  })

  it('保存できなければ、何も消さずに元に戻す', async () => {
    const { ask: request, store, system, user } = harness({ store: records() })
    const answer = await request('わたしを忘れて はい', {
      saveState: () => {
        throw new Error('disk full')
      },
    })
    assert.match(answer, /まだ何も消えていません/)
    assert.deepEqual([user.counter, user.loginBonus?.totalLoginCount], [12, 34])
    assert.deepEqual([system.reminderList.length, store.size], [3, 4])
  })

  it('頼まれたことを名簿に書いてから消し、消し終えたことも書く。書けなければ何も消さない', async () => {
    const steps: string[] = []
    const written = harness({
      store: records(),
      forgottenList: {
        append: (pubkey, at) => void steps.push(`${pubkey} ${at}`),
        appendErased: (_pubkey, at, erasedAt) => {
          steps.push(`done ${at} ${erasedAt} ${written.store.size}`)
          throw new Error('disk full')
        },
      },
    })
    await written.ask('わたしを忘れて')
    assert.equal(steps.length, 0)
    const done = await written.ask('わたしを忘れて はい', {
      clock: { now: () => new Date(5_000), unixTime: () => 5 },
      saveState: () => void steps.push('save'),
    })
    assert.deepEqual(steps, [`${PUBKEY} 5`, 'save', 'done 5 5 1'])
    assert.match(done, /^全部消しました/)
    assert.equal(written.user.counter, 0)

    const failed = harness({
      store: records(),
      forgottenList: {
        append: () => {
          throw new Error('disk full')
        },
        appendErased: () => assert.fail(),
      },
    })
    assert.match(await failed.ask('わたしを忘れて はい'), /まだ何も消えていません/)
    assert.deepEqual([failed.user.counter, failed.store.size, failed.saves], [12, 4, []])
  })

  it('バックアップをとっているときだけ、控えに残る日数を伝える', async () => {
    const answer = '全部消しました！またね👋\n公開された投稿と、動作の記録(log)は残ります。'
    assert.equal(await harness().ask('わたしを忘れて はい'), answer)
    assert.equal(
      await harness({ backupKeptDays: 15 }).ask('わたしを忘れて はい'),
      `${answer}\n修理のための暗号化した控えには最長15日残ることがあり、そのあと消えます。`
    )
  })

  it('Redisにつながらないときは、分かったことと残ったものを答える', async () => {
    const erased: string[] = []
    const { ask: request, user } = harness({
      broken: true,
      forgottenList: {
        append: () => undefined,
        appendErased: (pubkey) => void erased.push(pubkey),
      },
    })
    assert.match(
      await request('わたしのデータ'),
      /ログボ 34日、リマインダ 2件です！\n通知の設定と許可証は、いま確認できませんでした…\n/
    )
    assert.equal(
      await request('わたしを忘れて はい'),
      'カウント、ログボ、リマインダ、todo、メモ、番号とお知らせ済みの印は消しました。\n通知の設定と許可証は、いま消せませんでした…\n' +
        '少し待ってから、もう一度「わたしを忘れて はい」と送ってください！'
    )
    assert.equal(user.counter, 0)
    assert.deepEqual(erased, [])
  })
})
