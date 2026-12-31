import type { CommandDefinition } from '@/core/command.js'
import type { PersonalDataSource } from '@/core/personal-data.js'
import {
  createAccessCommands,
  createAccessPersonalData,
  type AccessCommandDependencies,
} from '@/features/access/commands.js'
import {
  basicPersonalData,
  createBasicCommands,
  type BasicCommandDependencies,
} from '@/features/basic/commands.js'
import { createHelpCommand } from '@/features/basic/help.js'
import {
  createCurrencyCommands,
  type CurrencyCommandDependencies,
} from '@/features/currency/commands.js'
import { createCalendarCommands } from '@/features/calendar/commands.js'
import { createChoiceCommands } from '@/features/choice/commands.js'
import { createEntryCommands, entryPersonalData } from '@/features/entries/commands.js'
import { createNostrIdCommands } from '@/features/nostr-id/commands.js'
import {
  createPersonalDataCommands,
  type PersonalDataDependencies,
} from '@/features/personal-data/commands.js'
import { createRelayStatsCommands } from '@/features/relay-stats/commands.js'
import {
  createReminderCommands,
  reminderPersonalData,
  type ReminderCommandDependencies,
} from '@/features/reminder/commands.js'
import { createSearchCommands, type SearchCommandDependencies } from '@/features/search/commands.js'
import {
  createWeatherCommands,
  type WeatherCommandDependencies,
} from '@/features/weather/commands.js'
import type { HolidayCalendar, KeyValueStore, RelayQuery } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'

export interface CommandRegistryDependencies {
  basic: BasicCommandDependencies
  access: AccessCommandDependencies
  currency: CurrencyCommandDependencies
  reminder: ReminderCommandDependencies
  search: SearchCommandDependencies
  weather: WeatherCommandDependencies
  relayQuery: RelayQuery
  botPublicKey: string
  holidays: HolidayCalendar
  personalData?: Pick<PersonalDataDependencies, 'forgottenList' | 'backupKeptDays'>
  logger: Logger
}

export function createCommandRegistry(
  dependencies: CommandRegistryDependencies
): CommandDefinition[] {
  const { keyValueStore } = dependencies.access
  const searchCommands = createSearchCommands(dependencies.search)
  const accessCommands = createAccessCommands(dependencies.access)
  const commands: CommandDefinition[] = [
    ...createBasicCommands(dependencies.basic),
    ...createCurrencyCommands(dependencies.currency),
    ...createReminderCommands(dependencies.reminder),
    ...createEntryCommands(dependencies),
    ...createWeatherCommands(dependencies.weather),
    requiredCommand(searchCommands, 'calculator'),
    requiredCommand(accessCommands, 'passport'),
    requiredCommand(searchCommands, 'search'),
    ...createRelayStatsCommands(dependencies.relayQuery),
    requiredCommand(accessCommands, 'push-settings'),
    requiredCommand(accessCommands, 'reboot'),
    ...createChoiceCommands(),
    ...createNostrIdCommands(),
    ...createCalendarCommands(dependencies.holidays),
    ...createPersonalDataCommands({
      ...dependencies.personalData,
      logger: dependencies.logger,
      sources: personalDataSources(keyValueStore),
    }),
  ]
  commands.push(createHelpCommand(() => commands))
  return commands
}

/** 利用者ごとの記録の全種類。消す順に並べる。 */
export function personalDataSources(keyValueStore?: KeyValueStore): PersonalDataSource[] {
  return [
    basicPersonalData,
    reminderPersonalData,
    entryPersonalData,
    ...(keyValueStore === undefined ? [] : [createAccessPersonalData(keyValueStore)]),
  ]
}

function requiredCommand(commands: readonly CommandDefinition[], name: string): CommandDefinition {
  const command = commands.find((candidate) => candidate.name === name)
  if (command === undefined) {
    throw new Error(`command registryに${name}がありません`)
  }
  return command
}
