/** 「わたしを忘れて」と頼んだ人の名簿。だれのものかは、公開鍵を知っていて初めて分かる。 */
export interface ForgottenList {
  /** 頼まれたことを、消す前に書く。diskに書き終えてから戻る。書けなければ例外を投げる。 */
  append(pubkey: string, at: number): void
  /** `at` の頼みの分を、Redisまで全部消し終えたことを書く。 */
  appendErased(pubkey: string, at: number, erasedAt: number): void
}

export interface ForgottenRequest {
  /** 頼んだ時刻（秒）。 */
  at: number
  /** 全部消し終えた時刻（秒）。消し残したときや、途中で止まったときはない。 */
  erasedAt?: number
}

export interface ForgottenRequests {
  /** 頼んだ人ごとの、最後の頼み。 */
  latest: readonly ForgottenRequest[]
  /** 読めなかった行の数。 */
  unreadableLines: number
  /** この人の最後の頼み。頼んでいなければundefined。 */
  latestOf(pubkey: string): ForgottenRequest | undefined
}
