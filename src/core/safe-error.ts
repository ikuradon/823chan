const MAX_MESSAGE_LENGTH = 300
const MAX_CAUSES = 5
const MAX_AGGREGATED = 10

export interface SafeError {
  name: string
  message: string
  code?: string
  status?: number
  stack?: string
  cause?: SafeError
  /** AggregateErrorの内訳。 */
  errors?: SafeError[]
}

/**
 * errorのうち、記録してよい項目だけを取り出す。
 * HTTPやRedisのerrorは要求の中身（利用者の入力やURL）も持っているので、そのままは記録しない。
 */
export function toSafeError(error: Error, depth = 1): SafeError {
  const { code, status } = error as Error & { code?: unknown; status?: unknown }
  const cause = error.cause instanceof Error && depth < MAX_CAUSES ? error.cause : undefined
  return {
    name: error.name,
    message: safeMessage(error),
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof status === 'number' ? { status } : {}),
    ...(error.stack === undefined ? {} : { stack: stackFrames(error.stack) }),
    ...(cause === undefined ? {} : { cause: toSafeError(cause, depth + 1) }),
    ...(error instanceof AggregateError && depth < MAX_CAUSES
      ? {
          errors: error.errors
            .filter((inner): inner is Error => inner instanceof Error)
            .slice(0, MAX_AGGREGATED)
            .map((inner) => toSafeError(inner, depth + 1)),
        }
      : {}),
  }
}

/** 記録の詳細に含まれるerrorを、上の形に変える。 */
export function toSafeDetails(details: unknown): unknown {
  if (details instanceof Error) {
    return toSafeError(details)
  }
  if (typeof details !== 'object' || details === null || Array.isArray(details)) {
    return details
  }
  return Object.fromEntries(
    Object.entries(details).map(([key, value]) => [
      key,
      value instanceof Error ? toSafeError(value) : value,
    ])
  )
}

/** URLはserverまでを残す。 */
export function scrubUrl(value: string): string {
  return value.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#@]*@)?([^\s/?#]*)\S*/gi, '$1$2')
}

function safeMessage(error: Error): string {
  // JSON.parseなどのerrorは、読めなかった文の一部を引用する
  const message = scrubUrl(
    error instanceof SyntaxError ? error.message.replace(/["'].*["']/s, '…') : error.message
  )
  return message.length > MAX_MESSAGE_LENGTH ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…` : message
}

/** 先頭のmessageを除いた、呼び出し元の行だけにする。 */
function stackFrames(stack: string): string {
  return stack
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .join('\n')
}
