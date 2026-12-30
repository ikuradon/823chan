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

  constructor(private readonly options: TaskQueueOptions) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= this.options.concurrency) {
      if (this.waiting.length >= this.options.maxWaiting) {
        throw new ServiceBusyError()
      }
      // 終わったtaskが枠を渡してくれるので、runningは増やさない
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    } else {
      this.running += 1
    }
    try {
      return await task()
    } finally {
      const next = this.waiting.shift()
      if (next === undefined) {
        this.running -= 1
      } else {
        next()
      }
    }
  }
}
