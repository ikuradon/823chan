import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as nip19 from 'nostr-tools/nip19'

import { dispatchCommands } from '@/core/dispatcher.js'
import { toInactiveText } from '@/core/plain-text.js'
import {
  createDefaultSystemState,
  createDefaultUserState,
  type Entry,
  type EntryKind,
  type UserState,
} from '@/core/state.js'
import { createEntryCommands } from '@/features/entries/commands.js'

const NOTICE =
  '\n※ここへの投稿とわたしの答えは、だれでも読めます！秘密のことは書かないでください。(このお知らせは今回だけです)'
const FAILED = 'うまく保存できませんでした…\n少し待ってから、もう一度送ってください！'
const ID = '01'.repeat(32)
const NPUB = nip19.npubEncode('02'.repeat(32))

describe('todo', () => {
  it('覚えて、番号つきで見せて、終えて、消す', async () => {
    const { ask, saves, system } = harness()
    assert.equal(await ask('todo'), 'todoはありません！\n「todo 牛乳を買う」と送ると覚えます！')
    assert.equal(await ask('todo 牛乳を買う'), `todo 1番「牛乳を買う」を覚えました！${NOTICE}`)
    assert.equal(await ask('やぶみちゃん、ToDo：　卵を買う'), 'todo 2番「卵を買う」を覚えました！')
    assert.equal(
      await ask(`nostr:${NPUB} todo`),
      'あなたのtodoは2件です！\n1. 牛乳を買う\n2. 卵を買う\n終わったら「todo 1 できた」のように送ってください！'
    )
    assert.equal(
      await ask('todo 1 できた！'),
      'todo 1番「牛乳を買う」、できました🎉\nおつかれさまでした！'
    )
    assert.equal(await ask('todo ２番を消して'), 'todo 2番「卵を買う」を消しました！')
    assert.deepEqual([system.entries, saves()], [[], 4])
  })

  it('番号は使い回さず、消えた番号は別のものを指さない', async () => {
    const { ask, system } = harness()
    for (const text of ['A', 'B', 'C']) await ask(`todo ${text}`)
    await ask('todo 1 できた')
    assert.equal(
      await ask('todo 1 できた'),
      'todoの1番は見つかりませんでした…\n「todo」と送ると番号が分かります！'
    )
    await ask('todo 3 消して')
    await ask('todo 2 消して')
    assert.match(await ask('todo D'), /^todo 4番/)
    assert.deepEqual(
      system.entries.map(({ content }) => content),
      ['D']
    )
    // ほかの人の番号は別に数え、互いに触れない
    assert.match(await ask('todo E', { pubkey: 'other' }), /^todo 1番/)
    assert.match(await ask('todo 4 できた', { pubkey: 'other' }), /見つかりませんでした/)
    assert.equal((await ask('todo', { pubkey: 'other' })).includes('D'), false)
  })

  it('「まで」のある日時を読み、答えに書く', async () => {
    const { ask, system } = harness()
    await ask('todo 最初')
    const cases: Array<[text: string, content: string, at: string]> = [
      ['明日18時まで 牛乳を買う', '牛乳を買う', '2026-12-31(木) 18:00'],
      ['明日18時までに牛乳を買う', '牛乳を買う', '2026-12-31(木) 18:00'],
      ['牛乳を買う 明日の 18時まで', '牛乳を買う', '2026-12-31(木) 18:00'],
      ['牛乳を買う、金曜までに', '牛乳を買う', '2027-01-01(金) 09:00'],
      ['金曜まで 牛乳を買う', '牛乳を買う', '2027-01-01(金) 09:00'],
      ['1/10まで 会議は10時からの資料', '会議は10時からの資料', '2027-01-10(日) 09:00'],
      ['3時間後まで 返信', '返信', '2026-12-30(水) 23:00'],
      ['明日18時まで 10時集合の資料', '10時集合の資料', '2026-12-31(木) 18:00'],
    ]
    for (const [text, content, at] of cases) {
      assert.match(
        await ask(`todo ${text}`),
        new RegExp(`「${content}」を覚えました！\n${escape(at)} に`)
      )
      assert.equal(system.entries.at(-1)?.content, content)
    }
    assert.match(await ask('todo 一覧'), /\n2\. 牛乳を買う \(🔔2026-12-31\(木\) 18:00\)\n/)
  })

  it('読めない日時、過ぎた日時は、覚えずに答える', async () => {
    const { ask, system } = harness()
    const unreadable = /^いつまでなのか読み取れませんでした/
    for (const [text, expected] of [
      ['来週まで 牛乳', unreadable],
      ['牛乳を買う 来週までに', unreadable],
      ['30分まで 牛乳', unreadable],
      ['明日まで 18時に牛乳', unreadable],
      ['明日 牛乳を買う 18時まで', unreadable],
      ['明日3時まで 牛乳', /^3時が午前か午後か/],
      ['今日まで 牛乳', /^何時か分かりません/],
      ['今日の19時まで 牛乳', /^2026-12-30\(水\) 19:00 はもう過ぎています/],
      ['明日18時まで', /^覚えることが読み取れません/],
      ['\u200b', /^覚えることが読み取れません/],
    ] as const) {
      assert.match(await ask(`todo ${text}`), expected, text)
    }
    assert.deepEqual(system.entries, [])
  })

  it('「まで」のない日時と、日時でない「まで」は、文のまま覚える', async () => {
    const { ask, system } = harness()
    await ask('todo 最初')
    for (const text of [
      '駅まで歩く',
      '最後まで 読む',
      '明日までの宿題',
      '100均に行く',
      '2つ買う',
    ]) {
      assert.equal(
        await ask(`todo ${text}`),
        `todo ${system.entries.length}番「${text}」を覚えました！`
      )
    }
    assert.match(
      await ask('todo 明日 牛乳を買う'),
      /「明日 牛乳を買う」を覚えました！\nお知らせがいるときは/
    )
    assert.ok(system.entries.every(({ dueAt }) => dueAt === undefined))
  })

  it('番号のない「できた」や、いくつもの番号は、聞き返す', async () => {
    const { ask, system } = harness()
    for (const text of ['A', 'B']) await ask(`todo ${text}`)
    for (const text of ['todo できた', 'todo 消して', 'todo 1 2 できた', 'todo 1と2を消して']) {
      assert.equal(
        await ask(text),
        'どのtodoか、番号を1つ書いてください！\n例: todo 1 消して',
        text
      )
    }
    assert.equal(system.entries.length, 2)
  })

  it('長い一覧は10件ずつ見せる', async () => {
    const { ask, fill } = harness()
    fill(12, 'todo')
    const first = await ask('todo')
    assert.match(first, /^あなたのtodoは12件です！ \(1\/2ページ\)\n1\. x\n/)
    assert.match(first, /\n10\. x\n続きは「todo 一覧 2」で見られます！\n/)
    assert.match(await ask('todo 一覧 2'), /\(2\/2ページ\)\n11\. x\n12\. x\n終わったら「todo 11 /)
    assert.equal(await ask('todo 一覧 3'), 'todoの一覧は2ページまでです…')
  })
})

describe('メモ', () => {
  it('覚えて、探して、全部見せて、消す', async () => {
    const { ask, system } = harness()
    const long = `型番は${'あ'.repeat(60)}`
    assert.equal(
      await ask('メモ Wi-Fiの型番はＸ１'),
      `メモ 1番「Wi-Fiの型番はＸ１」を覚えました！${NOTICE}`
    )
    await ask(`メモ ${long}\n2行目`)
    assert.equal(
      await ask('メモ'),
      `あなたのメモは2件です！\n1. Wi-Fiの型番はＸ１\n2. 型番は${'あ'.repeat(36)}…\n` +
        '全部読むときは「メモ 1」、消すときは「メモ 1 消して」です！'
    )
    assert.equal(await ask('メモ 2'), `メモ 2番\n${long}\n2行目`)
    for (const text of ['メモ 探して wi-fi x1', 'メモ x1を探して', 'めも X1 さがして']) {
      assert.match(await ask(text), /のメモは1件です！\n1\. Wi-Fiの型番はＸ１$/, text)
    }
    assert.match(await ask('メモ 探して 型番'), /^「型番」のメモは2件です！/)
    assert.equal(await ask('メモ 探して 鍵'), '「鍵」のメモは見つかりませんでした…')
    assert.match(await ask('メモ 探して'), /^探す言葉を書いてください/)
    assert.equal(system.entries.length, 2)

    // 探すつもりで書いたかもしれないとき
    assert.match(await ask('メモ 型番'), /\n前のメモを探すときは「メモ 探して 型番」/)
    assert.equal(await ask('メモ 3 消して'), 'メモ 3番「型番」を消しました！')
    assert.equal(
      await ask('メモ 消して'),
      'どのメモか、番号を1つ書いてください！\n例: メモ 1 消して'
    )
  })

  it('link、引用、hashtagは働かない形で見せ、元の文は本人の投稿で示す', async () => {
    const { ask } = harness()
    const text = `https://example.com/a #タグ nostr:${NPUB} v1.2 C# lnbc1qqqqqqqqqq`
    const shown = `https：//example．com/a # タグ ${NPUB.slice(0, 9)}… v1.2 C# lnbc1qqqq…`
    assert.equal(
      await ask(`メモ ${text}`),
      `メモ 1番「${[...shown].slice(0, 39).join('')}…」を覚えました！${NOTICE}`
    )
    assert.equal(
      await ask('メモ 1'),
      `メモ 1番\n${shown}\n書いたとおりの文はこちらです！ nostr:${nip19.noteEncode(ID)}`
    )
    for (const hidden of ['nos\u200btr:', 'nostr:nostr:', 'NOSTR: ']) {
      const answer = await ask(`メモ x ${hidden}${NPUB} y`)
      assert.ok(!/nostr:|npub1\w{5}/i.test(answer), answer)
    }
    assert.ok(!/#[^\s#]/.test(toInactiveText('##a ＃b')))
  })

  it('終わりの言及は、botの宛名とみなして除く', async () => {
    const { ask, system } = harness()
    await ask(`メモ 鍵は${'\n'}箱 nostr:${NPUB} nostr:${NPUB}`)
    assert.equal(system.entries[0]?.content, '鍵は\n箱')
    assert.match(await ask(`メモ nostr:${NPUB}`), /^あなたのメモは1件/)
  })
})

describe('todoとメモに共通すること', () => {
  it('公開のお知らせは、保存できて届いたときに1度だけ', async () => {
    const { ask, control, user } = harness()
    control.savingFails = true
    assert.equal(await ask('メモ A'), FAILED)
    assert.equal(user.person, undefined)
    control.savingFails = false
    control.replyFails = true
    await assert.rejects(ask('メモ A'), /closed/)
    control.replyFails = false
    assert.ok((await ask('メモ B')).endsWith(NOTICE))
    assert.equal(await ask('todo C'), 'todo 1番「C」を覚えました！')
    assert.deepEqual(user.person, { noticeShown: true, lastTodo: 1, lastMemo: 2, lastTalkAt: 0 })
  })

  it('保存できなければ、終えたり消したりしない', async () => {
    const { ask, control, system } = harness()
    await ask('todo A')
    control.savingFails = true
    assert.equal(await ask('todo 1 できた'), FAILED)
    assert.equal(await ask('todo 1 消して'), FAILED)
    assert.equal(system.entries.length, 1)
  })

  it('200文字、1人30件ずつ、全体で2000件まで', async () => {
    const { ask, fill, system } = harness()
    const tooLong = /^todoは200文字までです/
    assert.match(await ask(`todo ${'👨‍👩‍👧'.repeat(200)}`), /覚えました/)
    assert.match(await ask(`todo ${'あ'.repeat(201)}`), tooLong)
    assert.match(await ask(`todo 明日18時まで ${'あ '.repeat(30_000)}`), tooLong)
    fill(30, 'todo')
    assert.match(await ask('todo A'), /^todoは1人30件までです/)
    assert.match(await ask('メモ A'), /^メモ 1番/)
    fill(2_000, 'memo', 'other')
    assert.equal(await ask('メモ A'), 'メモがいっぱいで覚えられませんでした…')
    assert.equal(system.entries.length, 2_000)
  })

  it('秘密鍵が書いてあれば、覚えも返信もせずに知らせる', async () => {
    const { ask, system } = harness()
    const secret = nip19.nsecEncode(new Uint8Array(32).fill(1))
    for (const text of [`メモ ${secret}`, `todo A\n${secret}`, `メモ 探して ${secret}`]) {
      const answer = await ask(text)
      assert.match(answer, /^それは秘密鍵\(nsec\)みたいです/)
      assert.ok(!answer.includes('nsec1'))
    }
    assert.deepEqual(system.entries, [])
  })
})

function escape(value: string): string {
  return value.replace(/[()]/g, '\\$&')
}

function harness() {
  const system = createDefaultSystemState()
  const users = new Map<string, UserState>()
  const userOf = (pubkey: string) => {
    const user = users.get(pubkey) ?? createDefaultUserState()
    users.set(pubkey, user)
    return user
  }
  const now = new Date('2026-12-30T20:00:00')
  const control = { savingFails: false, replyFails: false }
  let saves = 0
  const commands = createEntryCommands({
    logger: { info: () => undefined, error: () => undefined },
  })
  return {
    system,
    control,
    user: userOf('author'),
    saves: () => saves,
    fill: (count: number, kind: EntryKind, eventPubkey = 'author') => {
      system.entries = Array.from(
        { length: count },
        (_, index): Entry => ({
          kind,
          number: index + 1,
          content: 'x',
          reminded: false,
          eventId: ID,
          eventPubkey,
          eventKind: 1,
          eventTags: [],
        })
      )
    },
    ask: async (content: string, { pubkey = 'author' } = {}) => {
      const replies: string[] = []
      await dispatchCommands(commands, {
        event: { id: ID, pubkey, kind: 1, content, tags: [], created_at: 0, sig: '' },
        system,
        user: userOf(pubkey),
        clock: { now: () => now, unixTime: () => now.getTime() / 1_000 },
        random: { next: () => 0 },
        reply: async (reply) => {
          if (control.replyFails) throw new Error('closed')
          replies.push(reply)
        },
        react: async () => undefined,
        requestShutdown: () => undefined,
        saveState: () => {
          if (control.savingFails) throw new Error('disk full')
          saves += 1
        },
      })
      return replies.join('\n---\n')
    },
  }
}
