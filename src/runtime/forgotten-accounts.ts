import { forgetPerson, type PersonalDataSource } from '@/core/personal-data.js'
import { type BotState, createDefaultUserState } from '@/core/state.js'
import type { ForgottenRequest, ForgottenRequests } from '@/ports/forgotten-list.js'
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
  /** 写しが、消し終えたあとのものとは言えない人の数。 */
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
 *
 * stateは、消すことと写しの時刻の更新を1度の保存で行うので、頼みの時刻と比べればよい。
 * Redisは保存のあとに消すので、その間の写しにはまだ記録がある。消し終えた時刻と比べ、
 * 終えたことが分からなければ、写しがいつのものでも消す。
 */
export async function forgetAgain(
  dependencies: ForgetAgainDependencies
): Promise<ForgetAgainResult> {
  const { requests, sources, state, stateCopiedAt = 0, externalCopiedAt, logger } = dependencies
  const isStateDue = ({ at }: ForgottenRequest) => at >= stateCopiedAt
  const isExternalDue = ({ erasedAt = Infinity }: ForgottenRequest) =>
    externalCopiedAt !== undefined && erasedAt >= externalCopiedAt
  const holdersWho = (holders: Iterable<string>, isDue: (request: ForgottenRequest) => boolean) =>
    [...holders].filter((pubkey) => {
      const request = requests.latestOf(pubkey)
      return request !== undefined && isDue(request)
    })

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
  const statePeople = holdersWho(stateHolders, isStateDue)
  const externalPeople = holdersWho(externalHolders, isExternalDue)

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
    if (statePeople.length > 0) dependencies.saveState()
    for (const pubkey of externalPeople) {
      if ((await forget(pubkey, 'external')).length > 0) failed += 1
    }
  }

  return {
    state: { requested: requests.latest.filter(isStateDue).length, found: statePeople.length },
    ...(externalCopiedAt === undefined
      ? {}
      : {
          external: {
            requested: requests.latest.filter(isExternalDue).length,
            found: externalPeople.length,
            failed,
          },
        }),
  }
}
