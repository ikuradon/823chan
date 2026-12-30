import * as Sentry from '@sentry/node'

import { type SafeError, toSafeError } from '@/core/safe-error.js'
import type { Logger } from '@/ports/logger.js'

/** 同じ場所のerrorが続くときに、次を送るまでの時間。 */
const REPORT_INTERVAL_MS = 10 * 60 * 1_000

export function initSentry(dsn: string, options: Partial<Sentry.NodeOptions> = {}): void {
  Sentry.init({
    dsn,
    tracesSampleRate: 1,
    beforeBreadcrumb: (breadcrumb) => {
      if (breadcrumb.data !== undefined) {
        breadcrumb.data = scrubRequestData(breadcrumb.data)
      }
      return breadcrumb
    },
    beforeSendSpan: (span) => {
      span.data = scrubRequestData(span.data)
      if (span.description !== undefined) {
        span.description = scrubUrl(span.description)
      }
      return span
    },
    ...options,
  })
}

export function reportError(message: string, error: Error): void {
  Sentry.captureException(toReportedError(toSafeError(error)), { extra: { message } })
}

/** 記録したerrorをSentryにも送る。 */
export function createReportingLogger(
  logger: Logger,
  report: (message: string, error: Error) => void = reportError,
  now: () => number = Date.now
): Logger {
  const reportedAt = new Map<string, number>()
  return {
    info: (message, details) => logger.info(message, details),
    error: (message, details) => {
      logger.error(message, details)
      const error = findError(details)
      const last = reportedAt.get(message)
      if (error === undefined || (last !== undefined && now() - last < REPORT_INTERVAL_MS)) {
        return
      }
      reportedAt.set(message, now())
      report(message, error)
    },
  }
}

/** 要求先はserverまでを残す。pathとqueryには利用者の入力や鍵が入ることがある。 */
export function scrubRequestData<T extends object>(data: T): T {
  return Object.fromEntries(
    Object.entries(data)
      .filter(([key]) => !/query|fragment|statement|arguments|target|path/i.test(key))
      .map(([key, value]) => [
        key,
        typeof value === 'string' ? scrubUrl(value) : (value as unknown),
      ])
  ) as T
}

function scrubUrl(value: string): string {
  return value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@]*@)?([^\s/?#]*)\S*/gi, '$1$2')
}

function findError(details: unknown): Error | undefined {
  if (details instanceof Error) {
    return details
  }
  return typeof details === 'object' && details !== null
    ? Object.values(details).find((value) => value instanceof Error)
    : undefined
}

function toReportedError(safe: SafeError): Error {
  const { name, message, code, status, stack } = safe
  // Sentryはcauseだけをたどるので、内訳は最初の1つを送る
  const cause = safe.cause ?? safe.errors?.[0]
  const labels = [code, status].filter(
    (label) => label !== undefined && !message.includes(`${label}`)
  )
  const error = new Error(labels.length === 0 ? message : `${message} (${labels.join(', ')})`)
  error.name = name
  error.stack = `${name}: ${error.message}\n${stack ?? ''}`
  if (cause !== undefined) {
    error.cause = toReportedError(cause)
  }
  return error
}
