import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { npubEncode } from 'nostr-tools/nip19'

import { toSafeDisplayName } from '@/features/relay-stats/display-name.js'

const PUBKEY = 'ab'.repeat(32)
const NPUB = npubEncode(PUBKEY)
const SHORT_NPUB = `${NPUB.slice(0, 9)}…${NPUB.slice(-4)}`
const safe = (name: string) => toSafeDisplayName(name, PUBKEY)

describe('投稿に載せる名前', () => {
  it('ふつうの名前は変えない', () => {
    for (const name of [
      'やぶみちゃん',
      'Alice Example',
      'たろう@日本 🎉',
      '👨‍👩‍👧 家族',
      '❤️',
      '👍🏽',
      '🇯🇵',
      'か゚',
      'Zoë',
      'محمد',
      'नमस्ते',
      'v1.',
      'C# / F#',
      'ｱｲｳ (仮)',
      '…',
    ]) {
      assert.equal(safe(name), name.normalize('NFC'))
    }
  })

  it('1行、30文字までにし、文字の途中で切らない', () => {
    assert.equal(safe('上\n下\r\n左\u2028右\t中'), '上 下 左 右 中')
    assert.equal(safe('あ'.repeat(30)), 'あ'.repeat(30))
    assert.equal(safe('あ'.repeat(65_000)), `${'あ'.repeat(29)}…`)
    const families = safe('👨‍👩‍👧'.repeat(20))
    assert.equal(families, `${'👨‍👩‍👧'.repeat(5)}…`)
    assert.equal([...safe(`e${'\u0301'.repeat(400)}`)].length, 3)
  })

  it('link、引用、hashtagを残さない', () => {
    assert.equal(safe('太郎 https://example.com/a?b'), '太郎')
    assert.equal(safe('太郎 nostr:npub1abc'), '太郎')
    assert.equal(safe(`太郎 @${NPUB}`), '太郎 @')
    assert.equal(safe('#tag 太郎＃タグ'), 'tag 太郎タグ')
    assert.equal(safe('example.com'), 'example．com')
    assert.equal(safe('www.example.com 太郎'), '太郎')
    // 取り除いたあとに、つながって現れるもの
    assert.doesNotMatch(safe('nos\u200btr:no\u200bte1qqqqqqqq'), /nostr:|note1/)
    assert.doesNotMatch(safe('ht\u202etps://example.com'), /:\/\//)
    assert.doesNotMatch(safe('##＃#tag'), /[#＃]/)
  })

  it('見えない文字と、向きを変える文字を除く', () => {
    assert.equal(safe('\u202e太\u200b郎\u2066\ufeff'), '太郎')
    assert.equal(safe('太\u200d郎\ufe0f'), '太郎')
    assert.equal(safe('太\u{e0041}郎\u3164'), '太郎')
  })

  it('何も残らなければ、短いnpubにする', () => {
    for (const name of ['', ' \n ', '\u200b\u2800\u3164', 'https://example.com', '\u200d\ufe0f']) {
      assert.equal(safe(name), SHORT_NPUB)
    }
  })
})
