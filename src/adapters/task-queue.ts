import { ServiceBusyError } from '@/ports/external-services.js'

export interface TaskQueueOptions {
  /** 同時に動かす数。 */
  concurrency: number
  /** 順番を待てる数。超えた分は `ServiceBusyError` で断る。 */
  maxWaiting: number
}

/** 同時実行数と待ち行列の長さに上限のある、先着順の実行係。 */
export class TaskQueue {
  private running = 0
  private readonly waiting: (() => void)[] = []
  private readonly waitingFirst: (() => void)[] = []

  constructor(private readonly options: TaskQueueOptions) {}

  /** `first` のtaskは待ち行列の上限に関係なく受け付け、ほかより先に動かす。 */
  async run<T>(task: () => Promise<T>, first = false): Promise<T> {
    if (this.running >= this.options.concurrency) {
      if (!first && this.waiting.length >= this.options.maxWaiting) {
        throw new ServiceBusyError()
      }
      // 終わったtaskが枠を渡してくれるので、runningは増やさない
      await new Promise<void>((resolve) => (first ? this.waitingFirst : this.waiting).push(resolve))
    } else {
      this.running += 1
    }
    try {
      return await task()
    } finally {
      const next = this.waitingFirst.shift() ?? this.waiting.shift()
      if (next === undefined) {
        this.running -= 1
      } else {
        next()
      }
    }
  }
}
