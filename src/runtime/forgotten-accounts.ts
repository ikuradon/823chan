import { forgetPerson, type PersonalDataSource } from '@/core/personal-data.js'
import { type BotState, createDefaultUserState } from '@/core/state.js'
import type { ForgottenRequests } from '@/ports/forgotten-list.js'
import type { Logger } from '@/ports/logger.js'

export interface ForgetAgainDependencies {
  requests: ForgottenRequests
  sources: readonly PersonalDataSource[]
  state: BotState
  saveState(): void
  /** stateの写しの時刻（秒）。分からなければ、頼みより古いとみなす。 */
  stateCopiedAt?: number
  /** Redisなどの写しの時刻（秒）。戻していなければundefinedにし、触らない。 */
  externalCopiedAt?: number
  dryRun: boolean
  logger: Logger
}

export interface ForgetAgainCount {
  /** 写しより新しい頼みをした人の数。 */
  requested: number
  /** そのうち、写しに記録のある人の数。 */
  found: number
}

export interface ForgetAgainResult {
  state: ForgetAgainCount
  external?: ForgetAgainCount & { failed: number }
}

/**
 * 戻した写しから、「わたしを忘れて」と頼んだ人の記録をもう一度消す。
 *
 * 記録の多くは作った時刻を持たないので、写しの時刻と比べる。頼みより古い（同じ時刻を含む）写しなら、
 * その人の記録はどれも頼みより前のもの。新しい写しなら、もう消したあとで、残っているのは戻ってきてからのもの。
 */
export async function forgetAgain(
  dependencies: ForgetAgainDependencies
): Promise<ForgetAgainResult> {
  const { requests, sources, state, stateCopiedAt = 0, externalCopiedAt, logger } = dependencies
  const isDue = (copiedAt: number) => (pubkey: string) =>
    (requests.lastAt(pubkey) ?? -1) >= copiedAt
  const requested = (copiedAt: number) => requests.times.filter((at) => at >= copiedAt).length

  // Redisが読めなければ、何も変えないうちに失敗させる
  const externalHolders = new Set<string>()
  if (externalCopiedAt !== undefined) {
    for (const { external } of sources) {
      for (const pubkey of (await external?.holders()) ?? []) externalHolders.add(pubkey)
    }
  }
  const stateHolders = new Set(
    sources.flatMap((source) => [...(source.state?.holders(state) ?? [])])
  )
  const statePeople = [...stateHolders].filter(isDue(stateCopiedAt))
  const externalPeople = [...externalHolders].filter(isDue(externalCopiedAt ?? 0))

  let failed = 0
  if (!dependencies.dryRun) {
    const forget = (pubkey: string, only: 'state' | 'external') =>
      forgetPerson(
        sources,
        {
          pubkey,
          system: state.system,
          user: state.users.get(pubkey) ?? createDefaultUserState(),
        },
        {
          only,
          saveState: () => undefined,
          onExternalError: (error) => logger.error('記録を消せませんでした', error),
        }
      )
    for (const pubkey of statePeople) await forget(pubkey, 'state')
    // 保存すると写しの時刻が進み、次は消さなくなる。だから全員分をまとめて1度で保存する
    if (statePeople.length > 0) dependencies.saveState()
    for (const pubkey of externalPeople) {
      if ((await forget(pubkey, 'external')).length > 0) failed += 1
    }
  }

  return {
    state: { requested: requested(stateCopiedAt), found: statePeople.length },
    ...(externalCopiedAt === undefined
      ? {}
      : {
          external: {
            requested: requested(externalCopiedAt),
            found: externalPeople.length,
            failed,
          },
        }),
  }
}
