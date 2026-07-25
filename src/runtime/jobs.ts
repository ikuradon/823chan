import { format, getUnixTime, subDays, subSeconds } from 'date-fns'
import * as cron from 'node-cron'
import type { ScheduledTask } from 'node-cron'
import type { Event } from 'nostr-tools/core'

import type { Clock } from '@/core/clock.js'
import type { BotState } from '@/core/state.js'
import { countUserEvents, generateRanking } from '@/features/relay-stats/commands.js'
import type { CurrencyRateProvider, Healthcheck, RelayQuery } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'
import type { MemoryStore } from '@/ports/memory-store.js'
import type { Publisher } from '@/ports/publisher.js'
import type { RelayClient } from '@/ports/relay-client.js'

export const JOB_SCHEDULES = {
  dailyRanking: '0 0 * * *',
  saveMemory: '*/5 * * * *',
  updateCurrency: '*/5 * * * *',
  deliverReminders: '*/30 * * * * *',
  healthcheck: '* * * * *',
} as const

export interface JobDependencies {
  state: BotState
  memoryStore: MemoryStore
  publisher: Publisher
  relayQuery: RelayQuery
  currencyRates: CurrencyRateProvider
  healthcheck?: Healthcheck
  relay: Pick<RelayClient, 'getStatus'>
  clock: Clock
  logger: Logger
  timezone: string
}

export interface RegisteredJobs {
  stop(): void
}

export function registerJobs(dependencies: JobDependencies): RegisteredJobs {
  const tasks: ScheduledTask[] = [
    schedule(JOB_SCHEDULES.dailyRanking, () => runDailyRanking(dependencies), dependencies),
    schedule(
      JOB_SCHEDULES.saveMemory,
      () => {
        dependencies.memoryStore.save(dependencies.state)
      },
      dependencies
    ),
    schedule(JOB_SCHEDULES.updateCurrency, () => runCurrencyUpdate(dependencies), dependencies),
    schedule(JOB_SCHEDULES.deliverReminders, () => runReminderDelivery(dependencies), dependencies),
  ]

  if (dependencies.healthcheck !== undefined) {
    const healthcheck = dependencies.healthcheck
    tasks.push(
      schedule(
        JOB_SCHEDULES.healthcheck,
        () => runHealthcheck(healthcheck, dependencies.relay, dependencies.logger),
        dependencies
      )
    )
  }

  return {
    stop() {
      for (const task of tasks) {
        task.stop()
        void task.destroy()
      }
    },
  }
}

export async function runDailyRanking(
  dependencies: Pick<JobDependencies, 'clock' | 'relayQuery' | 'publisher'>
): Promise<void> {
  const currentDay = startOfLocalDay(dependencies.clock.now())
  const yesterday = subDays(currentDay, 1)
  const until = subSeconds(currentDay, 1)
  const events = await dependencies.relayQuery.scan({
    kinds: [1, 6, 7],
    since: getUnixTime(yesterday),
    until: getUnixTime(until),
  })

  for (const { kind, label } of [
    { kind: 1, label: 'ノート' },
    { kind: 6, label: 'リポスト' },
    { kind: 7, label: 'リアクション' },
  ]) {
    const ranking = await generateRanking(
      countUserEvents(events.filter((event) => event.kind === kind)),
      dependencies.relayQuery
    )
    await dependencies.publisher.post(
      `${label}(kind: ${kind})ランキングです！\n集計期間：${format(
        yesterday,
        'yyyy-MM-dd HH:mm'
      )} → ${format(until, 'yyyy-MM-dd HH:mm')}\n\n${ranking}`
    )
  }
}

export async function runCurrencyUpdate(
  dependencies: Pick<JobDependencies, 'clock' | 'currencyRates' | 'state'>
): Promise<void> {
  const rates = await dependencies.currencyRates.getRates()
  dependencies.state.system.currencyData = {
    ...rates,
    updateAt: dependencies.clock.unixTime(),
  }
}

export async function runReminderDelivery(
  dependencies: Pick<JobDependencies, 'clock' | 'logger' | 'memoryStore' | 'publisher' | 'state'>
): Promise<void> {
  const current = dependencies.clock.now().getTime()
  const dueReminders = dependencies.state.system.reminderList.filter(
    (reminder) => reminder.remindAt <= current
  )

  const results = await Promise.all(
    dueReminders.map(async (reminder) => {
      const target: Event = {
        id: reminder.eventId,
        pubkey: reminder.eventPubkey,
        kind: reminder.eventKind,
        tags: reminder.eventTags,
        content: '',
        created_at: dependencies.clock.unixTime(),
        sig: '',
      }
      const message = reminder.content.length === 0 ? '((🔔))' : `((🔔)) ${reminder.content}`
      try {
        await dependencies.publisher.reply(message, target)
        return { delivered: true, reminder } as const
      } catch (error) {
        dependencies.logger.error('reminderの配信に失敗しました', {
          eventId: reminder.eventId,
          remindAt: reminder.remindAt,
          error,
        })
        return { delivered: false, reminder } as const
      }
    })
  )

  const deliveredReminders = new Set(
    results.filter((result) => result.delivered).map((result) => result.reminder)
  )
  if (deliveredReminders.size === 0) {
    return
  }

  dependencies.state.system.reminderList = dependencies.state.system.reminderList.filter(
    (reminder) => !deliveredReminders.has(reminder)
  )
  dependencies.memoryStore.save(dependencies.state)
}

export async function runHealthcheck(
  healthcheck: Healthcheck,
  relay: Pick<RelayClient, 'getStatus'>,
  logger: Logger
): Promise<void> {
  const relayStatus = relay.getStatus()
  if (relayStatus.state !== 'connected') {
    logger.error('リレー未接続のためhealthcheckを送信しません', relayStatus)
    return
  }
  const result = await healthcheck.ping()
  logger.info('healthcheckに成功しました', result)
}

function schedule(
  expression: string,
  task: () => void | Promise<void>,
  dependencies: Pick<JobDependencies, 'logger' | 'timezone'>
): ScheduledTask {
  return cron.schedule(
    expression,
    () => {
      Promise.resolve(task()).catch((error: unknown) => {
        dependencies.logger.error(`cron job (${expression}) に失敗しました`, error)
      })
    },
    { timezone: dependencies.timezone }
  )
}

function startOfLocalDay(date: Date): Date {
  const result = new Date(date)
  result.setHours(0, 0, 0, 0)
  return result
}
