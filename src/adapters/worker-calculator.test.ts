import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'

import { evaluateExpression } from '@/adapters/expression-calculator.js'
import { TaskQueue } from '@/adapters/task-queue.js'
import { WorkerCalculator } from '@/adapters/worker-calculator.js'
import { ServiceBusyError } from '@/ports/external-services.js'

describe('WorkerCalculator', () => {
  const calculator = new WorkerCalculator()
  after(() => calculator.close())

  it('同じthreadで計算したときと同じ答えを返す', async () => {
    for (const input of ['1+1', 'sin(pi)', '0.1+0.2', '100!', 'tanh(1)', '1/3']) {
      assert.equal(await calculator.calculate(input), evaluateExpression(input), input)
    }
    assert.equal(await calculator.calculate('1/0'), '')
  })

  it('時間内に終わらない式をあきらめ、次の式は計算する', async () => {
    const strict = new WorkerCalculator({ timeLimitMs: 40 })
    try {
      assert.equal(await strict.calculate('1+1'), '2')
      const long = Array.from({ length: 60 }, () => '1000!').join('+')
      assert.equal(await strict.calculate(long), '')
      assert.equal(await strict.calculate('1+2'), '3')
    } finally {
      await strict.close()
    }
  })

  it('計算中もほかの処理を止めない', async () => {
    const long = Array.from({ length: 60 }, () => '1000!').join('+')
    await calculator.calculate('1')
    let ticks = 0
    const interval = setInterval(() => (ticks += 1), 5)
    assert.notEqual(await calculator.calculate(long), '')
    clearInterval(interval)
    assert.ok(ticks >= 3, `ticks: ${ticks}`)
  })

  it('待ちが上限を超えた分は計算しない', async () => {
    const small = new WorkerCalculator({ maxWaiting: 1 })
    try {
      assert.deepEqual(await Promise.all(['1', '2', '3'].map((input) => small.calculate(input))), [
        '1',
        '2',
        '',
      ])
    } finally {
      await small.close()
    }
  })
})

describe('TaskQueue', () => {
  it('同時実行数を守って先着順に動かし、失敗しても次へ進む', async () => {
    const queue = new TaskQueue({ concurrency: 2, maxWaiting: 3 })
    let running = 0
    let peak = 0
    const started: number[] = []
    const run = (index: number) =>
      queue.run(async () => {
        started.push(index)
        running += 1
        peak = Math.max(peak, running)
        await new Promise((resolve) => setTimeout(resolve, 2))
        running -= 1
        if (index === 0) throw new Error('failed')
        return index
      })
    const results = await Promise.allSettled([0, 1, 2, 3, 4, 5].map(run))

    assert.equal(peak, 2)
    assert.deepEqual(started, [0, 1, 2, 3, 4])
    assert.equal(results[0]?.status, 'rejected')
    assert.ok(results[5]?.status === 'rejected' && results[5].reason instanceof ServiceBusyError)
    assert.equal(await queue.run(async () => 'next'), 'next')
  })
})
