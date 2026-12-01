import type { CommandContext, CommandDefinition, CommandOutcome } from '@/core/command.js'

export async function dispatchCommands(
  commands: readonly CommandDefinition[],
  context: CommandContext
): Promise<CommandOutcome> {
  let outcome: CommandOutcome = 'skipped'

  for (const command of commands) {
    const matched = command.match(context.event.content)
    if (matched === null) {
      continue
    }
    if (outcome === 'handled' && !command.runWhenAlreadyHandled) {
      continue
    }

    // 現行の wFlag と同じく、後続 command の結果で outcome を更新する。
    outcome = await matched.execute(context)
  }

  return outcome
}
