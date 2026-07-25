import * as nip19 from 'nostr-tools/nip19'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import type { Calculator, NoteSearch } from '@/ports/external-services.js'

export interface SearchCommandDependencies {
  calculator: Calculator
  search: NoteSearch
}

export function createSearchCommands(dependencies: SearchCommandDependencies): CommandDefinition[] {
  return [
    defineCommand({
      name: 'calculator',
      help: {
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
        usage: 'search <キーワード>',
        description: '入力されたキーワードをリレーから検索します！',
      },
      match(content) {
        return content.match(/\bsearch\s(.*)/i)?.[1] ?? null
      },
      handle: async (context, keyword) => {
        if (keyword.length === 0) {
          await context.reply('よくわかりませんでした…')
          return 'handled'
        }

        const noteIds = await dependencies.search.search(keyword)
        const message =
          noteIds.length === 0
            ? 'みつかりませんでした…'
            : `検索結果は以下の通りです！\n${noteIds
                .map((id) => `nostr:${nip19.noteEncode(id)}`)
                .join('\n')}\n`
        await context.reply(message)
        return 'handled'
      },
    }),
  ]
}
