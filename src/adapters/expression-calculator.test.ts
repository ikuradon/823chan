import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  evaluateExpression,
  ExpressionCalculationError,
  ExpressionCalculator,
} from '@/adapters/expression-calculator.js'

describe('ExpressionCalculator', () => {
  const calculator = new ExpressionCalculator()

  it('演算子の優先順位と任意精度小数を扱う', async () => {
    assert.equal(await calculator.calculate('1 + 2 * 3'), '7')
    assert.equal(await calculator.calculate('(1 + 2) * 3'), '9')
    assert.equal(await calculator.calculate('-2^2'), '-4')
    assert.equal(await calculator.calculate('2^-3'), '0.125')
    assert.equal(await calculator.calculate('2**10'), '1024')
    assert.equal(await calculator.calculate('10 % 3'), '1')
    assert.equal(await calculator.calculate('0.1 + 0.2'), '0.3')
    assert.equal(await calculator.calculate('1 / 3'), '0.3333333333333333333333333333333333333333')
  })

  it('定数、暗黙の掛け算、全角入力を扱う', async () => {
    assert.equal(await calculator.calculate('2pi / pi'), '2')
    assert.equal(await calculator.calculate('2(3 + 4)'), '14')
    assert.equal(await calculator.calculate('２×（３＋４）'), '14')
    assert.equal(await calculator.calculate('sin(π / 2)'), '1')
    assert.equal(await calculator.calculate('ln(e)'), '1')
  })

  it('指数・対数・三角関数とbc互換の短縮名を扱う', async () => {
    assert.equal(await calculator.calculate('sqrt(81) + cbrt(27)'), '12')
    assert.equal(await calculator.calculate('log10(1000) + log2(8)'), '6')
    assert.equal(await calculator.calculate('pow(2, 8)'), '256')
    assert.equal(await calculator.calculate('s(pi/2) + c(0) + e(0)'), '3')
    assert.equal(await calculator.calculate('a(1) / (pi / 4)'), '1')
    assert.equal(await calculator.calculate('l(e)'), '1')
    assert.equal(await calculator.calculate('sin(pi)'), '0')
  })

  it('tanhは大きな値で1に収まり、境目の前後でも同じ答えになる', async () => {
    assert.equal(
      await calculator.calculate('tanh(20)'),
      '0.9999999999999999915032914894168220454386'
    )
    assert.equal(await calculator.calculate('tanh(99)'), '1')
    assert.equal(await calculator.calculate('tanh(101)'), '1')
    assert.equal(await calculator.calculate('tanh(-9999)'), '-1')
    assert.equal(await calculator.calculate('tanh(-101) + 1'), '0')

    const startedAt = performance.now()
    assert.equal(await calculator.calculate('tanh(300000)'), '1')
    assert.ok(performance.now() - startedAt < 2_000)
  })

  it('精度内で正確に表せる小数は整数へ丸めない', async () => {
    assert.equal(await calculator.calculate('10^-36'), '1e-36')
    assert.equal(await calculator.calculate('1 + 10^-36'), '1.000000000000000000000000000000000001')
    assert.equal(
      await calculator.calculate('-1 - 10^-36'),
      '-1.000000000000000000000000000000000001'
    )
    assert.equal(
      await calculator.calculate('1 + 10^-37'),
      '1.0000000000000000000000000000000000001'
    )
    assert.equal(
      await calculator.calculate('1 + 10^-39'),
      '1.000000000000000000000000000000000000001'
    )
    assert.equal(await calculator.calculate('10^-45'), '1e-45')
    assert.equal(
      await calculator.calculate('1.234567890123456789012345678901234567890123456789e-45'),
      '1.23456789012345678901234567890123456789e-45'
    )
    assert.equal(
      await calculator.calculate('(1 / 3) * 10^-45'),
      '3.333333333333333333333333333333333333333e-46'
    )
  })

  it('丸め・集約・角度変換・階乗を扱う', async () => {
    assert.equal(await calculator.calculate('round(1.235, 2)'), '1.24')
    assert.equal(await calculator.calculate('round(1234, -2)'), '1200')
    assert.equal(await calculator.calculate('min(3, 1, 2)'), '1')
    assert.equal(await calculator.calculate('max(3, 1, 2)'), '3')
    assert.equal(await calculator.calculate('sum(1, 2, 3)'), '6')
    assert.equal(await calculator.calculate('avg(1, 2, 3)'), '2')
    assert.equal(await calculator.calculate('hypot(3, 4)'), '5')
    assert.equal(await calculator.calculate('deg(pi)'), '180')
    assert.equal(await calculator.calculate('5!'), '120')
    assert.equal(await calculator.calculate('factorial(6)'), '720')
  })

  it('不正な式と実数範囲外の計算は空文字を返す', async () => {
    assert.equal(await calculator.calculate('x = 1'), '')
    assert.equal(await calculator.calculate('unknown(1)'), '')
    assert.equal(await calculator.calculate('(1 + 2'), '')
    assert.equal(await calculator.calculate('1 / 0'), '')
    assert.equal(await calculator.calculate('sqrt(-1)'), '')
    assert.equal(await calculator.calculate('tan(pi / 2)'), '')
    assert.equal(await calculator.calculate('atan2(0, 0)'), '')
    assert.equal(await calculator.calculate('2^10001'), '')
    assert.equal(await calculator.calculate('('.repeat(33) + '1' + ')'.repeat(33)), '')
    assert.equal(await calculator.calculate('1'.repeat(513)), '')
  })

  it('詳細APIではparse errorをtyped errorとして伝える', () => {
    assert.throws(() => evaluateExpression('1 +'), ExpressionCalculationError)
  })
})
