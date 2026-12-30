import {
  defineCommand,
  HELP_GROUPS,
  type CommandContext,
  type CommandDefinition,
} from '@/core/command.js'
import { randomItem } from '@/core/random.js'
import { UNKNOWN_COMMAND_COOLDOWN_SECONDS } from '@/core/state.js'
import { greetingMessage } from '@/features/basic/commands.js'

export function createHelpCommand(
  getCommands: () => readonly CommandDefinition[]
): CommandDefinition {
  return defineCommand({
    name: 'help',
    runWhenAlreadyHandled: false,
    match: (content) => content.match(/(\bhelp\b|ヘルプ|へるぷ)/i),
    handle: async (context) => {
      await context.reply(formatHelp(context, getCommands()))
      return 'handled'
    },
  })
}

export async function handleUnknownCommand(context: CommandContext): Promise<void> {
  if (context.clock.unixTime() - context.user.failedTimer >= UNKNOWN_COMMAND_COOLDOWN_SECONDS) {
    const message = `${randomItem(context.random, ['知らない', 'わからない', 'コマンド合ってる？'])}${randomItem(
      context.random,
      ['…', '！', '']
    )}`
    await context.reply(message)
  }
  context.user.failedTimer = context.clock.unixTime()
}

export function formatHelp(
  context: Pick<CommandContext, 'clock'>,
  commands: readonly CommandDefinition[]
): string {
  const entries = commands.flatMap((command) => (command.help === undefined ? [] : [command.help]))
  return [
    `${greetingMessage(context.clock.now())} やぶみちゃんです！`,
    '現在は出来ることは以下の通りです！',
    ...HELP_GROUPS.flatMap((group) => [
      `【${group}】`,
      ...entries
        .filter((entry) => entry.group === group)
        .map((entry) => `(${entry.usage}) : ${entry.description}`),
    ]),
  ].join('\n')
}
