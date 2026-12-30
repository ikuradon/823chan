import { Decimal } from 'decimal.js'

import type { Calculator } from '@/ports/external-services.js'

// 表示は40桁。内部は保護桁を足した2つの精度で計算し、
// 精度によって変わる部分を丸め誤差として見分ける。
const DISPLAY_PRECISION = 40
const COARSE_PRECISION = DISPLAY_PRECISION + 10
const FINE_PRECISION = DISPLAY_PRECISION + 20

const CalculationDecimal = Decimal.clone({
  precision: COARSE_PRECISION,
  rounding: Decimal.ROUND_HALF_UP,
  modulo: Decimal.ROUND_DOWN,
  minE: -10_000,
  maxE: 10_000,
  toExpNeg: -30,
  toExpPos: 100,
})

const MAX_INPUT_LENGTH = 512
const MAX_TOKENS = 256
const MAX_NESTING_DEPTH = 32
const MAX_FUNCTION_ARGUMENTS = 32
const MAX_NUMERIC_DIGITS = 100
const MAX_ABSOLUTE_EXPONENT = new CalculationDecimal(10_000)
const MAX_FACTORIAL = 1_000
const MAX_ROUNDING_PLACES = 100
// 整数との差がこれ未満で、かつ精度を変えると差が大きく変わる（丸め誤差だけでできている）値を整数へ寄せる。
// 例: sin(pi) は50桁で約1e-50、60桁で約1e-60になる。正確な小数や本物の小さい値は精度で変わらない。
const DISPLAY_SNAP_TOLERANCE = new CalculationDecimal('1e-40')
const ROUNDING_NOISE_RELATIVE_CHANGE = new CalculationDecimal('0.5')
// tanh(100) と1の差は約3e-87で、内部の精度（60桁）では1になる
const TANH_SATURATION = new CalculationDecimal(100)
const TRIGONOMETRIC_SINGULARITY_TOLERANCE = new CalculationDecimal('1e-30')

type CalculationValue = Decimal
type TokenType =
  | 'number'
  | 'identifier'
  | 'operator'
  | 'left-parenthesis'
  | 'right-parenthesis'
  | 'comma'
  | 'end'

interface Token {
  type: TokenType
  text: string
  position: number
}

interface FunctionDefinition {
  minimumArguments: number
  maximumArguments: number
  evaluate(arguments_: readonly CalculationValue[]): CalculationValue
}

export class ExpressionCalculationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ExpressionCalculationError'
  }
}

export class ExpressionCalculator implements Calculator {
  calculate(input: string): Promise<string> {
    try {
      return Promise.resolve(evaluateExpression(input))
    } catch (error) {
      if (error instanceof ExpressionCalculationError) {
        return Promise.resolve('')
      }
      throw error
    }
  }
}

export function evaluateExpression(input: string): string {
  const tokens = tokenize(input)
  const coarse = evaluateWithPrecision(tokens, COARSE_PRECISION)
  const fine = evaluateWithPrecision(tokens, FINE_PRECISION)
  return formatResult(coarse, fine)
}

function evaluateWithPrecision(tokens: readonly Token[], precision: number): CalculationValue {
  CalculationDecimal.set({ precision })
  try {
    return new ExpressionParser(tokens).parse()
  } finally {
    CalculationDecimal.set({ precision: COARSE_PRECISION })
  }
}

class ExpressionParser {
  private currentIndex = 0
  private nestingDepth = 0
  private readonly tokens: readonly Token[]

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens
  }

  parse(): CalculationValue {
    if (this.current().type === 'end') {
      calculationError('式が空です')
    }

    const result = this.parseAdditive()
    if (this.current().type !== 'end') {
      calculationError(`位置${this.current().position}付近の構文を解釈できません`)
    }
    return ensureFinite(result)
  }

  private parseAdditive(): CalculationValue {
    let left = this.parseMultiplicative()

    while (this.matchesOperator('+') || this.matchesOperator('-')) {
      const operator = this.previous().text
      const right = this.parseMultiplicative()
      left = calculate(() => (operator === '+' ? left.plus(right) : left.minus(right)))
    }

    return left
  }

  private parseMultiplicative(): CalculationValue {
    let left = this.parseUnary()

    while (true) {
      if (this.matchesOperator('*') || this.matchesOperator('/') || this.matchesOperator('%')) {
        const operator = this.previous().text
        const right = this.parseUnary()
        left = calculate(() => {
          if (operator === '*') {
            return left.times(right)
          }
          if (operator === '/') {
            return left.dividedBy(right)
          }
          return left.modulo(right)
        })
        continue
      }

      if (this.startsImplicitMultiplication()) {
        const right = this.parseUnary()
        left = calculate(() => left.times(right))
        continue
      }

      return left
    }
  }

  private parseUnary(): CalculationValue {
    if (this.matchesOperator('+')) {
      return this.withNesting(() => this.parseUnary())
    }
    if (this.matchesOperator('-')) {
      return calculate(() => this.withNesting(() => this.parseUnary()).negated())
    }
    return this.parsePower()
  }

  private parsePower(): CalculationValue {
    const base = this.parsePostfix()
    if (!this.matchesOperator('^') && !this.matchesOperator('**')) {
      return base
    }

    const exponent = this.withNesting(() => this.parseUnary())
    if (exponent.abs().greaterThan(MAX_ABSOLUTE_EXPONENT)) {
      calculationError('指数が大きすぎます')
    }
    return calculate(() => base.toPower(exponent))
  }

  private parsePostfix(): CalculationValue {
    let value = this.parsePrimary()
    while (this.matchesOperator('!')) {
      value = factorial(value)
    }
    return value
  }

  private parsePrimary(): CalculationValue {
    if (this.matchesType('number')) {
      return calculate(() => new CalculationDecimal(this.previous().text))
    }

    if (this.matchesType('identifier')) {
      const identifier = this.previous().text.toLowerCase()
      if (this.matchesType('left-parenthesis')) {
        return this.withNesting(() => this.parseFunctionCall(identifier))
      }

      const constant = constants().get(identifier)
      if (constant === undefined) {
        calculationError(`不明な定数です: ${identifier}`)
      }
      return constant
    }

    if (this.matchesType('left-parenthesis')) {
      return this.withNesting(() => {
        const value = this.parseAdditive()
        this.consume('right-parenthesis', '閉じ括弧が必要です')
        return value
      })
    }

    calculationError(`位置${this.current().position}に数値または式が必要です`)
  }

  private parseFunctionCall(identifier: string): CalculationValue {
    const arguments_: CalculationValue[] = []
    if (!this.matchesType('right-parenthesis')) {
      do {
        if (arguments_.length >= MAX_FUNCTION_ARGUMENTS) {
          calculationError('関数の引数が多すぎます')
        }
        arguments_.push(this.parseAdditive())
      } while (this.matchesType('comma'))
      this.consume('right-parenthesis', '関数呼び出しの閉じ括弧が必要です')
    }

    const definition = FUNCTIONS.get(identifier)
    if (definition === undefined) {
      calculationError(`不明な関数です: ${identifier}`)
    }
    if (
      arguments_.length < definition.minimumArguments ||
      arguments_.length > definition.maximumArguments
    ) {
      calculationError(`${identifier}の引数の数が正しくありません`)
    }

    return calculate(() => definition.evaluate(arguments_))
  }

  private startsImplicitMultiplication(): boolean {
    return this.current().type === 'identifier' || this.current().type === 'left-parenthesis'
  }

  private matchesOperator(operator: string): boolean {
    if (this.current().type !== 'operator' || this.current().text !== operator) {
      return false
    }
    this.currentIndex += 1
    return true
  }

  private matchesType(type: TokenType): boolean {
    if (this.current().type !== type) {
      return false
    }
    this.currentIndex += 1
    return true
  }

  private consume(type: TokenType, message: string): void {
    if (!this.matchesType(type)) {
      calculationError(message)
    }
  }

  private current(): Token {
    return this.tokens[this.currentIndex] ?? this.tokens[this.tokens.length - 1]!
  }

  private previous(): Token {
    return this.tokens[this.currentIndex - 1]!
  }

  private withNesting<T>(operation: () => T): T {
    this.nestingDepth += 1
    if (this.nestingDepth > MAX_NESTING_DEPTH) {
      calculationError('式の入れ子が深すぎます')
    }
    try {
      return operation()
    } finally {
      this.nestingDepth -= 1
    }
  }
}

const constantsByPrecision = new Map<number, ReadonlyMap<string, CalculationValue>>()

/** 現在の計算精度で求めた定数。精度ごとに一度だけ計算する。 */
function constants(): ReadonlyMap<string, CalculationValue> {
  const precision = CalculationDecimal.precision
  let cached = constantsByPrecision.get(precision)
  if (cached === undefined) {
    const pi = CalculationDecimal.acos(-1)
    cached = new Map<string, CalculationValue>([
      ['pi', pi],
      ['π', pi],
      ['e', CalculationDecimal.exp(1)],
      ['tau', pi.times(2)],
      ['phi', new CalculationDecimal(5).sqrt().plus(1).dividedBy(2)],
    ])
    constantsByPrecision.set(precision, cached)
  }
  return cached
}

function pi(): CalculationValue {
  return constants().get('pi')!
}

const FUNCTIONS = createFunctions()

function createFunctions(): ReadonlyMap<string, FunctionDefinition> {
  const functions = new Map<string, FunctionDefinition>()
  const define = (
    names: readonly string[],
    minimumArguments: number,
    maximumArguments: number,
    evaluate: FunctionDefinition['evaluate']
  ) => {
    const definition = { minimumArguments, maximumArguments, evaluate }
    for (const name of names) {
      functions.set(name, definition)
    }
  }

  define(['abs'], 1, 1, ([value]) => value!.abs())
  define(['sqrt'], 1, 1, ([value]) => value!.sqrt())
  define(['cbrt'], 1, 1, ([value]) => value!.cbrt())
  define(['pow'], 2, 2, ([base, exponent]) => {
    if (exponent!.abs().greaterThan(MAX_ABSOLUTE_EXPONENT)) {
      calculationError('指数が大きすぎます')
    }
    return base!.toPower(exponent!)
  })

  define(['sin', 's'], 1, 1, ([value]) => value!.sin())
  define(['cos', 'c'], 1, 1, ([value]) => value!.cos())
  define(['tan'], 1, 1, ([value]) => {
    const cosine = value!.cos()
    if (cosine.abs().lessThan(TRIGONOMETRIC_SINGULARITY_TOLERANCE)) {
      calculationError('tanを定義できない角度です')
    }
    return value!.sin().dividedBy(cosine)
  })
  define(['asin'], 1, 1, ([value]) => value!.asin())
  define(['acos'], 1, 1, ([value]) => value!.acos())
  define(['atan', 'a'], 1, 1, ([value]) => value!.atan())
  define(['atan2'], 2, 2, ([y, x]) => {
    if (y!.isZero() && x!.isZero()) {
      calculationError('atan2(0, 0)は定義されていません')
    }
    return CalculationDecimal.atan2(y!, x!)
  })

  define(['sinh'], 1, 1, ([value]) => value!.sinh())
  define(['cosh'], 1, 1, ([value]) => value!.cosh())
  define(['tanh'], 1, 1, ([value]) =>
    value!.abs().greaterThan(TANH_SATURATION)
      ? new CalculationDecimal(value!.isNegative() ? -1 : 1)
      : value!.tanh()
  )
  define(['asinh'], 1, 1, ([value]) => value!.asinh())
  define(['acosh'], 1, 1, ([value]) => value!.acosh())
  define(['atanh'], 1, 1, ([value]) => value!.atanh())

  define(['exp', 'e'], 1, 1, ([value]) => value!.exp())
  define(['ln', 'l'], 1, 1, ([value]) => value!.ln())
  define(['log'], 1, 2, ([value, base]) =>
    base === undefined ? value!.ln() : value!.logarithm(base)
  )
  define(['log10'], 1, 1, ([value]) => CalculationDecimal.log10(value!))
  define(['log2'], 1, 1, ([value]) => CalculationDecimal.log2(value!))

  define(['floor'], 1, 1, ([value]) => value!.floor())
  define(['ceil'], 1, 1, ([value]) => value!.ceil())
  define(['trunc'], 1, 1, ([value]) => value!.truncated())
  define(['round'], 1, 2, ([value, places]) =>
    places === undefined ? value!.round() : roundToPlaces(value!, places)
  )
  define(
    ['sign'],
    1,
    1,
    ([value]) => new CalculationDecimal(value!.isZero() ? 0 : value!.isPositive() ? 1 : -1)
  )

  define(['min'], 1, MAX_FUNCTION_ARGUMENTS, (arguments_) => CalculationDecimal.min(...arguments_))
  define(['max'], 1, MAX_FUNCTION_ARGUMENTS, (arguments_) => CalculationDecimal.max(...arguments_))
  define(['sum'], 1, MAX_FUNCTION_ARGUMENTS, (arguments_) => CalculationDecimal.sum(...arguments_))
  define(['avg', 'average'], 1, MAX_FUNCTION_ARGUMENTS, (arguments_) =>
    CalculationDecimal.sum(...arguments_).dividedBy(arguments_.length)
  )
  define(['hypot'], 1, MAX_FUNCTION_ARGUMENTS, (arguments_) =>
    CalculationDecimal.hypot(...arguments_)
  )
  define(['clamp'], 3, 3, ([value, minimum, maximum]) => {
    if (minimum!.greaterThan(maximum!)) {
      calculationError('clampの最小値が最大値を超えています')
    }
    return CalculationDecimal.clamp(value!, minimum!, maximum!)
  })

  define(['rad', 'radians'], 1, 1, ([degrees]) => degrees!.times(pi()).dividedBy(180))
  define(['deg', 'degrees'], 1, 1, ([radians]) => radians!.times(180).dividedBy(pi()))
  define(['percent'], 1, 1, ([value]) => value!.dividedBy(100))
  define(['fact', 'factorial'], 1, 1, ([value]) => factorial(value!))
  define(['mod'], 2, 2, ([value, divisor]) => value!.modulo(divisor!))

  return functions
}

function roundToPlaces(value: CalculationValue, places: CalculationValue): CalculationValue {
  if (!places.isInteger() || places.abs().greaterThan(MAX_ROUNDING_PLACES)) {
    calculationError(`roundの桁数は-${MAX_ROUNDING_PLACES}から${MAX_ROUNDING_PLACES}です`)
  }

  const numericPlaces = places.toNumber()
  if (numericPlaces >= 0) {
    return value.toDecimalPlaces(numericPlaces)
  }

  const factor = new CalculationDecimal(10).toPower(-numericPlaces)
  return value.dividedBy(factor).round().times(factor)
}

function factorial(value: CalculationValue): CalculationValue {
  if (!value.isInteger() || value.isNegative() || value.greaterThan(MAX_FACTORIAL)) {
    calculationError(`階乗は0から${MAX_FACTORIAL}までの整数にのみ使えます`)
  }

  let result = new CalculationDecimal(1)
  const maximum = value.toNumber()
  for (let current = 2; current <= maximum; current += 1) {
    result = result.times(current)
  }
  return ensureFinite(result)
}

function tokenize(rawInput: string): readonly Token[] {
  const input = normalizeInput(rawInput)
  if (input.length === 0) {
    return [{ type: 'end', text: '', position: 0 }]
  }
  if (input.length > MAX_INPUT_LENGTH) {
    calculationError(`式は${MAX_INPUT_LENGTH}文字以内にしてください`)
  }

  const tokens: Token[] = []
  let position = 0
  while (position < input.length) {
    const character = input[position]!
    if (/\s/u.test(character)) {
      position += 1
      continue
    }

    const number = input.slice(position).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i)?.[0]
    if (number !== undefined) {
      const digitCount = number.replaceAll(/\D/g, '').length
      if (digitCount > MAX_NUMERIC_DIGITS) {
        calculationError(`数値は${MAX_NUMERIC_DIGITS}桁以内にしてください`)
      }
      tokens.push({ type: 'number', text: number, position })
      position += number.length
      enforceTokenLimit(tokens)
      continue
    }

    if (/[a-z_]/i.test(character)) {
      let end = position + 1
      while (end < input.length && /[a-z0-9_]/i.test(input[end]!)) {
        end += 1
      }
      tokens.push({
        type: 'identifier',
        text: input.slice(position, end),
        position,
      })
      position = end
      enforceTokenLimit(tokens)
      continue
    }

    if (character === 'π') {
      tokens.push({ type: 'identifier', text: character, position })
      position += 1
      enforceTokenLimit(tokens)
      continue
    }

    if (input.startsWith('**', position)) {
      tokens.push({ type: 'operator', text: '**', position })
      position += 2
      enforceTokenLimit(tokens)
      continue
    }

    if ('+-*/%^!'.includes(character)) {
      tokens.push({ type: 'operator', text: character, position })
      position += 1
      enforceTokenLimit(tokens)
      continue
    }

    const punctuationType: TokenType | undefined =
      character === '('
        ? 'left-parenthesis'
        : character === ')'
          ? 'right-parenthesis'
          : character === ','
            ? 'comma'
            : undefined
    if (punctuationType !== undefined) {
      tokens.push({ type: punctuationType, text: character, position })
      position += 1
      enforceTokenLimit(tokens)
      continue
    }

    calculationError(`位置${position}に使用できない文字があります`)
  }

  tokens.push({ type: 'end', text: '', position: input.length })
  return tokens
}

function normalizeInput(input: string): string {
  return input
    .normalize('NFKC')
    .replaceAll(/[×·]/gu, '*')
    .replaceAll('÷', '/')
    .replaceAll(/[−–—]/gu, '-')
}

function enforceTokenLimit(tokens: readonly Token[]): void {
  if (tokens.length > MAX_TOKENS) {
    calculationError(`式の要素は${MAX_TOKENS}個以内にしてください`)
  }
}

function calculate(operation: () => CalculationValue): CalculationValue {
  try {
    return ensureFinite(operation())
  } catch (error) {
    if (error instanceof ExpressionCalculationError) {
      throw error
    }
    calculationError('計算できない値です')
  }
}

function ensureFinite(value: CalculationValue): CalculationValue {
  if (!value.isFinite() || value.isNaN()) {
    calculationError('計算結果が実数の範囲外です')
  }
  return value
}

function formatResult(coarse: CalculationValue, fine: CalculationValue): string {
  const nearestInteger = fine.round()
  const fineOffset = fine.minus(nearestInteger)
  const coarseOffset = coarse.minus(nearestInteger)
  const isRoundingNoise =
    !fineOffset.isZero() &&
    fineOffset.abs().lessThan(DISPLAY_SNAP_TOLERANCE) &&
    coarseOffset
      .minus(fineOffset)
      .abs()
      .greaterThan(fineOffset.abs().times(ROUNDING_NOISE_RELATIVE_CHANGE))
  return (isRoundingNoise ? nearestInteger : fine.toSignificantDigits(DISPLAY_PRECISION)).toString()
}

function calculationError(message: string): never {
  throw new ExpressionCalculationError(message)
}
