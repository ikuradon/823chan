import { format, getUnixTime, subDays, subSeconds } from 'date-fns'
import * as cron from 'node-cron'
import type { ScheduledTask, TaskFn, TaskOptions } from 'node-cron'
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

const DEFAULT_JOB_DRAIN_TIMEOUT_MS = 10_000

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
  stop(timeoutMs?: number): Promise<JobDrainResult>
}

export interface CronScheduler {
  schedule(expression: string, task: TaskFn, options?: TaskOptions): ScheduledTask
}

export type JobName = keyof typeof JOB_SCHEDULES

export interface JobDrainResult {
  timedOutJobNames: readonly JobName[]
}

interface InFlightJob {
  name: JobName
  execution: Promise<void>
}

export function registerJobs(
  dependencies: JobDependencies,
  scheduler: CronScheduler = cron
): RegisteredJobs {
  const inFlightJobs = new Set<InFlightJob>()
  const tasks: ScheduledTask[] = [
    schedule(
      'dailyRanking',
      () => runDailyRanking(dependencies),
      dependencies,
      scheduler,
      inFlightJobs
    ),
    schedule(
      'saveMemory',
      () => {
        dependencies.memoryStore.save(dependencies.state)
      },
      dependencies,
      scheduler,
      inFlightJobs
    ),
    schedule(
      'updateCurrency',
      () => runCurrencyUpdate(dependencies),
      dependencies,
      scheduler,
      inFlightJobs
    ),
    schedule(
      'deliverReminders',
      () => runReminderDelivery(dependencies),
      dependencies,
      scheduler,
      inFlightJobs
    ),
  ]

  if (dependencies.healthcheck !== undefined) {
    const healthcheck = dependencies.healthcheck
    tasks.push(
      schedule(
        'healthcheck',
        () => runHealthcheck(healthcheck, dependencies.relay, dependencies.logger),
        dependencies,
        scheduler,
        inFlightJobs
      )
    )
  }

  let stopPromise: Promise<JobDrainResult> | undefined
  return {
    stop(timeoutMs = DEFAULT_JOB_DRAIN_TIMEOUT_MS) {
      stopPromise ??= stopAndDrainJobs(tasks, inFlightJobs, timeoutMs)
      return stopPromise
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
  name: JobName,
  task: () => void | Promise<void>,
  dependencies: Pick<JobDependencies, 'logger' | 'timezone'>,
  scheduler: CronScheduler,
  inFlightJobs: Set<InFlightJob>
): ScheduledTask {
  const expression = JOB_SCHEDULES[name]
  return scheduler.schedule(
    expression,
    () => {
      const execution = runJob(name, expression, task, dependencies.logger)
      const inFlightJob = { name, execution }
      inFlightJobs.add(inFlightJob)
      void execution.then(
        () => inFlightJobs.delete(inFlightJob),
        () => inFlightJobs.delete(inFlightJob)
      )
      return execution
    },
    {
      timezone: dependencies.timezone,
      name,
      noOverlap: true,
    }
  )
}

async function runJob(
  name: JobName,
  expression: string,
  task: () => void | Promise<void>,
  logger: Logger
): Promise<void> {
  try {
    await task()
  } catch (error) {
    logger.error(`cron job (${name}) に失敗しました`, {
      expression,
      error,
    })
  }
}

async function stopAndDrainJobs(
  tasks: readonly ScheduledTask[],
  inFlightJobs: Set<InFlightJob>,
  timeoutMs: number
): Promise<JobDrainResult> {
  await Promise.all(tasks.map((task) => task.stop()))
  const timedOutJobNames = await drainJobs(inFlightJobs, normalizeDrainTimeout(timeoutMs))
  await Promise.all(tasks.map((task) => task.destroy()))
  return { timedOutJobNames }
}

async function drainJobs(
  inFlightJobs: Set<InFlightJob>,
  timeoutMs: number
): Promise<readonly JobName[]> {
  if (inFlightJobs.size === 0) {
    return []
  }

  let timeout: ReturnType<typeof setTimeout> | undefined
  const drained = Promise.allSettled(
    [...inFlightJobs].map((inFlightJob) => inFlightJob.execution)
  ).then(() => 'drained' as const)
  const timedOut = new Promise<'timed-out'>((resolve) => {
    timeout = setTimeout(() => resolve('timed-out'), timeoutMs)
  })
  const outcome = await Promise.race([drained, timedOut])
  if (timeout !== undefined) {
    clearTimeout(timeout)
  }
  if (outcome === 'drained') {
    return []
  }

  return [...new Set([...inFlightJobs].map((inFlightJob) => inFlightJob.name))]
}

function normalizeDrainTimeout(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_JOB_DRAIN_TIMEOUT_MS
}

function startOfLocalDay(date: Date): Date {
  const result = new Date(date)
  result.setHours(0, 0, 0, 0)
  return result
}
