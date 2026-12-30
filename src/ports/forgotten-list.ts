/** 「わたしを忘れて」と頼んだ人の名簿。だれのものかは、公開鍵を知っていて初めて分かる。 */
export interface ForgottenList {
  /** diskに書き終えてから戻る。書けなければ例外を投げる。 */
  append(pubkey: string, at: number): void
}

export interface ForgottenRequests {
  /** 頼んだ人ごとの、最後に頼んだ時刻（秒）。 */
  times: readonly number[]
  /** 読めなかった行の数。 */
  unreadableLines: number
  /** この人が最後に頼んだ時刻（秒）。頼んでいなければundefined。 */
  lastAt(pubkey: string): number | undefined
}
