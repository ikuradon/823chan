import type { Event } from 'nostr-tools/core'

import type { SystemState } from '@/core/state.js'

/** これより古いeventには答えない。 */
export const MAXIMUM_EVENT_AGE_SECONDS = 60
/** 時計のずれや冗談の範囲を超えて先の日時のeventには答えない。 */
const MAXIMUM_EVENT_LEAD_SECONDS = 15 * 60
const MAX_ENTRIES = 1_000

export function isAnswerableTime(createdAt: number, now: number): boolean {
  return (
    createdAt >= now - MAXIMUM_EVENT_AGE_SECONDS && createdAt <= now + MAXIMUM_EVENT_LEAD_SECONDS
  )
}

export function isHandled(system: Pick<SystemState, 'handledEvents'>, key: string): boolean {
  return system.handledEvents.some((handled) => handled.key === key)
}

/**
 * 先の日時のeventは、再接続や再起動のたびにリレーから届き直す。1度だけ答えるために記録する。
 * 今より前の日時のものは、購読の `since` とdedupeで届き直さない。
 */
export function claimEvent(
  system: Pick<SystemState, 'handledEvents'>,
  key: string,
  event: Pick<Event, 'created_at'>,
  now: number
): boolean {
  if (isHandled(system, key)) {
    return false
  }
  if (event.created_at >= now) {
    system.handledEvents = [
      ...system.handledEvents.filter(
        ({ createdAt }) => createdAt >= now - MAXIMUM_EVENT_AGE_SECONDS
      ),
      { key, createdAt: event.created_at },
    ]
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-MAX_ENTRIES)
  }
  return true
}
