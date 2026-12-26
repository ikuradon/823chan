/** 期限と件数に上限のあるcache。取得中の同じkeyは1回の取得を共有し、失敗は残さない。 */
export class TimedCache<T> {
  private readonly entries = new Map<string, { value: Promise<T>; expiresAt: number }>()

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now
  ) {}

  get(key: string, lifetimeMilliseconds: number, load: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key)
    if (cached !== undefined && this.now() < cached.expiresAt) {
      return cached.value
    }
    const value = load()
    const entry = { value, expiresAt: this.now() + lifetimeMilliseconds }
    this.entries.delete(key)
    this.entries.set(key, entry)
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries) break
      this.entries.delete(oldest)
    }
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
    })
    return value
  }

  delete(key: string): void {
    this.entries.delete(key)
  }
}
