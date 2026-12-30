import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  findPhraseBefore,
  parseForecastArguments,
  parseForecastPhrase,
} from '@/features/weather/request.js'

describe('findPhraseBefore', () => {
  it('正規表現で書いたときと同じ場所を見つける', () => {
    const parts = ['東京', 'はどこ', 'の天気', '図', ' ', '\n', '\u3000', 'の', 'a']
    let seed = 1
    const next = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % limit
    }
    for (let count = 0; count < 5_000; count += 1) {
      const content = Array.from({ length: next(9) }, () => parts[next(parts.length)]).join('')
      for (const [pattern, ending, except] of [
        [/(\S+)はどこ/i, 'はどこ', undefined],
        [/(\S+)の天気(?!図)/, 'の天気', '図'],
      ] as const) {
        const match = pattern.exec(content)
        assert.deepEqual(
          findPhraseBefore(content, ending, except),
          match && { before: content.slice(0, match.index), phrase: match[1] },
          JSON.stringify(content)
        )
      }
    }
  })

  it('長い文でも、文の長さに比例した時間で読む', () => {
    const contents = ['あ', 'の', '（', '今日の', '今日', 'の天気図', 'はどこ', '明日 '].map(
      (unit) => unit.repeat(Math.floor(40_000 / unit.length))
    )
    const startedAt = performance.now()
    for (const content of contents) {
      findPhraseBefore(content, 'はどこ')
      const found = findPhraseBefore(`${content}東京の天気`, 'の天気', '図')
      assert.ok(found)
      parseForecastPhrase(found.before, found.phrase)
      parseForecastArguments(content)
    }
    assert.ok(performance.now() - startedAt < 3_000)
  })

  it('長い文の終わりで聞かれても、場所と日を読む', () => {
    const found = findPhraseBefore(`${'長い話。'.repeat(2_000)}明日の東京の天気は？`, 'の天気')
    assert.ok(found)
    assert.deepEqual(parseForecastPhrase(found.before, found.phrase), { place: '東京', day: 1 })
  })
})
