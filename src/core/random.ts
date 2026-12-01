export interface RandomSource {
  next(): number
}

export const systemRandom: RandomSource = {
  next: () => Math.random(),
}

export function randomInteger(random: RandomSource, minimum: number, maximum: number): number {
  return Math.floor(random.next() * (maximum - minimum + 1)) + minimum
}

export function randomItem<T>(random: RandomSource, values: readonly T[]): T {
  if (values.length === 0) {
    throw new Error('空の配列から値を選択できません')
  }

  return values[randomInteger(random, 0, values.length - 1)]
}
