import { parentPort } from 'node:worker_threads'

// tsxはworkerの中のimportを変換しないので、Nodeがそのまま読める書き方にする。buildで.jsになる
import { ExpressionCalculator } from './expression-calculator.ts'

const calculator = new ExpressionCalculator()

parentPort?.on('message', (input: string) => {
  void calculator.calculate(input).then((result) => parentPort?.postMessage({ result }))
})
parentPort?.postMessage('ready')
