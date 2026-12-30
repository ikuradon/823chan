import type { Event } from 'nostr-tools/core'

import type { Clock } from '@/core/clock.js'
import type { RandomSource } from '@/core/random.js'
import type { SystemState, UserState } from '@/core/state.js'

export type CommandOutcome = 'handled' | 'skipped'

export interface CommandContext {
  event: Event
  system: SystemState
  user: UserState
  clock: Clock
  random: RandomSource
  reply(content: string): Promise<void>
  react(content: string): Promise<void>
  requestShutdown(): void
  /** stateをすぐに保存する。失敗したら例外を投げる。 */
  saveState(): void
}

/** helpの見出し。この順に並べる。 */
export const HELP_GROUPS = [
  'リマインダと暦',
  '天気と場所',
  'あそぶ',
  'しらべる',
  'あなたの設定と記録',
] as const

export interface HelpEntry {
  group: (typeof HELP_GROUPS)[number]
  usage: string
  description: string
}

export interface MatchedCommand {
  execute(context: CommandContext): Promise<CommandOutcome>
}

export interface CommandDefinition {
  name: string
  runWhenAlreadyHandled: boolean
  help?: HelpEntry
  match(content: string): MatchedCommand | null
}

interface TypedCommandDefinition<TMatch> {
  name: string
  runWhenAlreadyHandled?: boolean
  help?: HelpEntry
  match(content: string): TMatch | null
  handle(context: CommandContext, match: TMatch): Promise<CommandOutcome>
}

export function defineCommand<TMatch>(
  definition: TypedCommandDefinition<TMatch>
): CommandDefinition {
  return {
    name: definition.name,
    runWhenAlreadyHandled: definition.runWhenAlreadyHandled ?? true,
    ...(definition.help === undefined ? {} : { help: definition.help }),
    match(content) {
      const match = definition.match(content)
      if (match === null) {
        return null
      }

      return {
        execute: (context) => definition.handle(context, match),
      }
    },
  }
}
