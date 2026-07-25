export interface Clock {
  now(): Date
  unixTime(): number
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date()
  }

  unixTime(): number {
    return Math.floor(this.now().getTime() / 1000)
  }
}
