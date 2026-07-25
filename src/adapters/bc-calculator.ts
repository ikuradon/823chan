import { execFile } from 'node:child_process'

import type { Calculator } from '@/ports/external-services.js'

export type CalculatorExecutor = (
  input: string,
  options: { timeoutMilliseconds: number }
) => Promise<string>

const defaultExecutor: CalculatorExecutor = (input, options) =>
  new Promise((resolve, reject) => {
    const process = execFile(
      'bc',
      ['-l', '-s'],
      { timeout: options.timeoutMilliseconds },
      (error, stdout) => {
        if (error !== null) {
          reject(error)
          return
        }
        resolve(stdout.trim())
      }
    )

    process.stdin?.end(`${input}\n`)
  })

export class BcCalculator implements Calculator {
  constructor(private readonly execute: CalculatorExecutor = defaultExecutor) {}

  calculate(input: string): Promise<string> {
    return this.execute(input, { timeoutMilliseconds: 5_000 })
  }
}
