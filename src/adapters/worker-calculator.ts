import { extname } from 'node:path'
import { Worker } from 'node:worker_threads'

import { TaskQueue } from '@/adapters/task-queue.js'
import { ServiceBusyError, type Calculator } from '@/ports/external-services.js'

export interface WorkerCalculatorOptions {
  /** 1つの式にかけられる時間。超えたら計算できない式として扱う。 */
  timeLimitMs?: number
  maxWaiting?: number
}

const STARTUP_LIMIT_MS = 10_000

/** 式を別threadで1つずつ計算する。時間のかかる式でも、ほかの応答を待たせない。 */
export class WorkerCalculator implements Calculator {
  private readonly timeLimitMs: number
  private readonly queue: TaskQueue
  private worker: Promise<Worker> | undefined

  constructor(options: WorkerCalculatorOptions = {}) {
    this.timeLimitMs = options.timeLimitMs ?? 1_000
    this.queue = new TaskQueue({ concurrency: 1, maxWaiting: options.maxWaiting ?? 10 })
  }

  async calculate(input: string): Promise<string> {
    try {
      return await this.queue.run(() => this.evaluate(input))
    } catch (error) {
      if (error instanceof ServiceBusyError) return ''
      throw error
    }
  }

  async close(): Promise<void> {
    const worker = this.worker
    this.worker = undefined
    await (await worker?.catch(() => undefined))?.terminate()
  }

  private async evaluate(input: string): Promise<string> {
    this.worker ??= startWorker()
    try {
      const worker = await this.worker
      worker.postMessage(input)
      const reply = await nextMessage(worker, this.timeLimitMs)
      if (reply !== undefined) return (reply as { result: string }).result
    } catch (error) {
      await this.close()
      throw error
    }
    await this.close()
    return ''
  }
}

async function startWorker(): Promise<Worker> {
  // 開発時はtsxが.tsのまま動かす
  const extension = extname(import.meta.url)
  const worker = new Worker(new URL(`./calculator-worker${extension}`, import.meta.url))
  // 計算を待っていないときの異常終了で、process全体を落とさない
  worker.on('error', () => undefined)
  worker.unref()
  if ((await nextMessage(worker, STARTUP_LIMIT_MS)) === undefined) {
    await worker.terminate()
    throw new Error('計算用のthreadが起動しませんでした')
  }
  return worker
}

/** 次のmessage。期限までに来なければundefined。 */
function nextMessage(worker: Worker, limitMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      worker.off('message', onMessage)
      worker.off('error', onError)
      worker.off('exit', onExit)
      settle()
    }
    const onMessage = (message: unknown) => finish(() => resolve(message))
    const onError = (error: Error) => finish(() => reject(error))
    const onExit = () => finish(() => reject(new Error('計算用のthreadが終了しました')))
    const timer = setTimeout(() => finish(() => resolve(undefined)), limitMs)
    worker.on('message', onMessage)
    worker.on('error', onError)
    worker.on('exit', onExit)
  })
}
