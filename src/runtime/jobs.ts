import { format, getUnixTime, subDays, subSeconds } from 'date-fns'
import * as cron from 'node-cron'
import type { ScheduledTask, TaskFn, TaskOptions } from 'node-cron'
import type { Event } from 'nostr-tools/core'

import type { Clock } from '@/core/clock.js'
import type { BotState } from '@/core/state.js'
import { countUserEvents, generateRanking } from '@/features/relay-stats/commands.js'
import { collectDeliveries, type Delivery, endSilentRepeats } from '@/runtime/deliveries.js'
import type { Healthcheck, RelayQuery } from '@/ports/external-services.js'
import type { Logger } from '@/ports/logger.js'
import type { MemoryStore } from '@/ports/memory-store.js'
import type { Publisher } from '@/ports/publisher.js'
import { type RelayClient, RelayPublishError } from '@/ports/relay-client.js'

export const JOB_SCHEDULES = {
  dailyRanking: '0 0 * * *',
  saveMemory: '*/5 * * * *',
  deliverReminders: '*/30 * * * * *',
  healthcheck: '* * * * *',
} as const

const DEFAULT_JOB_DRAIN_TIMEOUT_MS = 10_000

export interface JobDependencies {
  state: BotState
  memoryStore: MemoryStore
  publisher: Publisher
  relayQuery: RelayQuery
  healthcheck?: Healthcheck
  relay: Pick<RelayClient, 'getStatus'>
  /** 接続してから、削除されたnoteの予定を取り除き終えたか。 */
  reminderDeletions: { isReady(): boolean }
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

  const failures: unknown[] = []
  for (const { kind, label } of [
    { kind: 1, label: 'ノート' },
    { kind: 6, label: 'リポスト' },
    { kind: 7, label: 'リアクション' },
  ]) {
    try {
      const ranking = await generateRanking(
        countUserEvents(events.filter((event) => event.kind === kind)),
        dependencies.relayQuery
      )
      await dependencies.publisher.post(
        `${label}(kind: ${kind})ランキングです！\n集計期間：${format(
          yesterday,
          'yyyy-MM-dd HH:mm'
        )} → ${format(until, 'yyyy-MM-dd HH:mm')}\n\n${ranking}`,
        null,
        { priority: true }
      )
    } catch (error) {
      failures.push(new Error(`${label}ランキングを投稿できませんでした`, { cause: error }))
    }
  }
  // 1つが失敗しても残りを投稿してから、失敗を伝える
  if (failures.length > 0) {
    throw failures.length === 1
      ? failures[0]
      : new AggregateError(failures, 'ランキングの投稿に失敗しました')
  }
}

/** 投稿の待ち行列にリマインダのために空けてある数より、少なく区切る。 */
const REMINDER_BATCH_SIZE = 50
const REMINDER_RETRY_LIMIT_MS = 24 * 60 * 60 * 1_000
/** この間の送り直しは同じevent idにする。応答だけが届かなかったときに2通にならない。 */
const SAME_EVENT_MS = 10 * 60 * 1_000

interface DeliveryAttempts {
  firstAt: number
  lastAt: number
  targetCreatedAt: number
}

/** 起動してからの配信の記録。保存しないので、停止中に時刻を過ぎた予定も送られる。 */
const deliveryAttempts = new WeakMap<object, DeliveryAttempts>()

type ReminderDeliveryDependencies = Pick<
  JobDependencies,
  'clock' | 'logger' | 'memoryStore' | 'publisher' | 'relay' | 'reminderDeletions' | 'state'
>

export async function runReminderDelivery(
  dependencies: ReminderDeliveryDependencies
): Promise<void> {
  const { state } = dependencies
  const current = dependencies.clock.now().getTime()
  const { connectedAt } = dependencies.relay.getStatus()
  if (dependencies.reminderDeletions.isReady() && endSilentRepeats(state, current, connectedAt)) {
    dependencies.memoryStore.save(state)
  }
  const lastAttempt = ({ source }: Delivery) => deliveryAttempts.get(source)?.lastAt ?? 0
  // 送れなかったものがほかを待たせないよう、まだ試していないものから送る
  const due = collectDeliveries(state, current).sort((a, b) => lastAttempt(a) - lastAttempt(b))

  for (let start = 0; start < due.length; start += REMINDER_BATCH_SIZE) {
    if (!dependencies.reminderDeletions.isReady()) {
      return
    }
    const batch = due
      .slice(start, start + REMINDER_BATCH_SIZE)
      .filter((delivery) => delivery.isPending())
    const outcomes = await Promise.all(
      batch.map((delivery) => deliverReminder(delivery, dependencies))
    )
    if (outcomes.some((outcome) => outcome !== 'retry')) {
      const now = dependencies.clock.now()
      batch.forEach((delivery, index) => {
        const outcome = outcomes[index]
        if (outcome !== 'retry') delivery.finish(now, outcome === 'delivered')
      })
      dependencies.memoryStore.save(state)
    } else if (batch.length > 0) {
      // リレーに送れない状態なので、残りは次の回にする
      return
    }
  }
}

async function deliverReminder(
  { source, at, message }: Delivery,
  { clock, logger, publisher }: ReminderDeliveryDependencies
): Promise<'delivered' | 'abandoned' | 'retry'> {
  const now = clock.now().getTime()
  const attempts = deliveryAttempts.get(source) ?? {
    firstAt: now,
    lastAt: now,
    targetCreatedAt: clock.unixTime(),
  }
  attempts.lastAt = now
  if (now - attempts.targetCreatedAt * 1_000 >= SAME_EVENT_MS) {
    attempts.targetCreatedAt = clock.unixTime()
  }
  deliveryAttempts.set(source, attempts)

  const target: Event = {
    id: source.eventId,
    pubkey: source.eventPubkey,
    kind: source.eventKind,
    tags: source.eventTags,
    content: '',
    created_at: attempts.targetCreatedAt,
    sig: '',
  }
  try {
    await publisher.reply(message, target, { priority: true })
    return 'delivered'
  } catch (error) {
    const abandoned =
      isPermanentRejection(error) || now - attempts.firstAt >= REMINDER_RETRY_LIMIT_MS
    logger.error(
      abandoned ? 'reminderを配信できないため取り除きます' : 'reminderの配信に失敗しました',
      { eventId: source.eventId, remindAt: at, error }
    )
    return abandoned ? 'abandoned' : 'retry'
  }
}

/** リレーがこのeventを断った。混雑やリレー側の障害は、送り直せば通ることがある。 */
function isPermanentRejection(error: unknown): boolean {
  return (
    error instanceof RelayPublishError &&
    error.code === 'relay-rejected' &&
    !/^(?:rate-limited|error|auth-required):/i.test(error.message)
  )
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
