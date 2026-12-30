import * as nip19 from 'nostr-tools/nip19'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import type { Calculator, NoteSearch, NoteSearchResult } from '@/ports/external-services.js'

export interface SearchCommandDependencies {
  calculator: Calculator
  search: NoteSearch
}

export function createSearchCommands(dependencies: SearchCommandDependencies): CommandDefinition[] {
  return [
    defineCommand({
      name: 'calculator',
      help: {
        group: 'しらべる',
        usage: 'calc <式>',
        description: '四則演算や一般的な数学関数を計算します！',
      },
      match(content) {
        return content.match(/calc\s(.*)/is)?.[1] ?? null
      },
      handle: async (context, formula) => {
        let message =
          formula.length === 0 ? '式が不明です…' : await dependencies.calculator.calculate(formula)
        if (message.length === 0) {
          message = '計算できませんでした…'
        } else {
          message = `結果は以下の通りです！\n${message}`
        }
        await context.reply(message)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'search',
      help: {
        group: 'しらべる',
        usage: 'search <キーワード>',
        description: '入力されたキーワードをリレーから検索します！',
      },
      match(content) {
        return content.match(/\bsearch\s(.*)/i)?.[1] ?? null
      },
      handle: async (context, rawKeyword) => {
        const keyword = rawKeyword.trim()
        if (keyword.length === 0) {
          await context.reply('よくわかりませんでした…')
          return 'handled'
        }

        await context.reply(searchMessage(await dependencies.search.search(keyword)))
        return 'handled'
      },
    }),
  ]
}

export function searchMessage(result: NoteSearchResult): string {
  switch (result.status) {
    case 'found':
      return result.noteIds.length === 0
        ? 'みつかりませんでした…'
        : `検索結果は以下の通りです！\n${result.noteIds
            .map((id) => `nostr:${nip19.noteEncode(id)}`)
            .join('\n')}\n`
    case 'too_expensive':
      return 'よく使われる言葉すぎて検索できませんでした…\n言葉を足して絞り込んでみてください！'
    case 'invalid_query':
      return 'その検索キーワードは使えないみたいです…\n書き方を変えてみてください！'
    case 'rate_limited':
      return result.retryAfterSeconds === undefined
        ? '検索が混み合っています…\n少し待ってからもう一度試してください！'
        : `検索が混み合っています…\n${result.retryAfterSeconds}秒ほど待ってからもう一度試してください！`
    case 'unavailable':
      return '検索サービスがうまく応答しませんでした…\nしばらくしてからもう一度試してください！'
  }
}
