import type { CommandDefinition } from '@/core/command.js'
import { createAccessCommands, type AccessCommandDependencies } from '@/features/access/commands.js'
import { createBasicCommands, type BasicCommandDependencies } from '@/features/basic/commands.js'
import { createHelpCommand } from '@/features/basic/help.js'
import {
  createCurrencyCommands,
  type CurrencyCommandDependencies,
} from '@/features/currency/commands.js'
import { createRelayStatsCommands } from '@/features/relay-stats/commands.js'
import {
  createReminderCommands,
  type ReminderCommandDependencies,
} from '@/features/reminder/commands.js'
import { createSearchCommands, type SearchCommandDependencies } from '@/features/search/commands.js'
import {
  createWeatherCommands,
  type WeatherCommandDependencies,
} from '@/features/weather/commands.js'
import type { RelayQuery } from '@/ports/external-services.js'

export interface CommandRegistryDependencies {
  basic: BasicCommandDependencies
  access: AccessCommandDependencies
  currency: CurrencyCommandDependencies
  reminder: ReminderCommandDependencies
  search: SearchCommandDependencies
  weather: WeatherCommandDependencies
  relayQuery: RelayQuery
}

export function createCommandRegistry(
  dependencies: CommandRegistryDependencies
): CommandDefinition[] {
  const searchCommands = createSearchCommands(dependencies.search)
  const accessCommands = createAccessCommands(dependencies.access)
  const commands: CommandDefinition[] = [
    ...createBasicCommands(dependencies.basic),
    ...createCurrencyCommands(dependencies.currency),
    ...createReminderCommands(dependencies.reminder),
    ...createWeatherCommands(dependencies.weather),
    requiredCommand(searchCommands, 'calculator'),
    requiredCommand(accessCommands, 'passport'),
    requiredCommand(searchCommands, 'search'),
    ...createRelayStatsCommands(dependencies.relayQuery),
    requiredCommand(accessCommands, 'push-settings'),
    requiredCommand(accessCommands, 'reboot'),
  ]
  commands.push(createHelpCommand(() => commands))
  return commands
}

function requiredCommand(commands: readonly CommandDefinition[], name: string): CommandDefinition {
  const command = commands.find((candidate) => candidate.name === name)
  if (command === undefined) {
    throw new Error(`command registryに${name}がありません`)
  }
  return command
}
