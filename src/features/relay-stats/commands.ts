import { getUnixTime, subDays, subMonths, subWeeks } from 'date-fns'
import type { Event } from 'nostr-tools/core'
import type { Filter } from 'nostr-tools/filter'
import * as nip19 from 'nostr-tools/nip19'
import { verifyEvent } from 'nostr-tools/pure'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import { INFO_COOLDOWN_SECONDS } from '@/core/state.js'
import { greetingMessage } from '@/features/basic/commands.js'
import { toSafeDisplayName } from '@/features/relay-stats/display-name.js'
import { ServiceBusyError, type RelayQuery } from '@/ports/external-services.js'

export interface UserEventCount {
  pubkey: string
  count: number
}

interface PeriodCounts {
  day: number
  week: number
  month: number
  total: number
}

const STATUS_LIFETIME_SECONDS = 10 * 60
const BUSY_MESSAGE = '集計が混み合っています…\n少し待ってからもう一度試してください！'

export function createRelayStatsCommands(relayQuery: RelayQuery): CommandDefinition[] {
  /** 集計中か、集計済みの `status` の答え。期限までは誰が聞いても同じものを返す。 */
  let sharedStatus: { message: Promise<string>; expiresAt: number } | undefined

  return [
    defineCommand({
      name: 'user-info',
      help: {
        usage: 'info|情報',
        description: 'あなたの統計情報をやぶみリレーから確認します！',
      },
      match: regexMatch(/(\binfo\b|情報)/i),
      handle: async (context) => {
        const elapsed = context.clock.unixTime() - context.user.infoTimer
        if (elapsed < INFO_COOLDOWN_SECONDS) {
          await context.reply(
            `しばらく経ってからもう一度実行してください…\ncooldown: ${INFO_COOLDOWN_SECONDS - elapsed}`
          )
          return 'handled'
        }

        // 集計が終わる前に続けて頼まれても、もう一度は始めない
        const previousTimer = context.user.infoTimer
        context.user.infoTimer = context.clock.unixTime()
        try {
          await context.reply(
            await createUserInfo(relayQuery, context.event.pubkey, context.clock.now())
          )
        } catch (error) {
          context.user.infoTimer = previousTimer
          if (!(error instanceof ServiceBusyError)) throw error
          await context.reply(BUSY_MESSAGE)
        }
        return 'handled'
      },
    }),
    defineCommand({
      name: 'relay-status',
      help: {
        usage: 'status|ステータス',
        description: 'やぶみリレーの統計情報を表示します！',
      },
      match: regexMatch(/(\bstatus\b|ステータス)/i),
      handle: async (context) => {
        const now = context.clock.unixTime()
        if (sharedStatus === undefined || now >= sharedStatus.expiresAt) {
          context.system.statusTimer = now
          const created = {
            message: createRelayStatus(relayQuery, context.clock.now()),
            expiresAt: now + STATUS_LIFETIME_SECONDS,
          }
          sharedStatus = created
          created.message.catch(() => {
            if (sharedStatus === created) sharedStatus = undefined
          })
        }
        let message: string
        try {
          message = await sharedStatus.message
        } catch (error) {
          if (!(error instanceof ServiceBusyError)) throw error
          message = BUSY_MESSAGE
        }
        await context.reply(message)
        return 'handled'
      },
    }),
  ]
}

async function createUserInfo(relayQuery: RelayQuery, pubkey: string, now: Date): Promise<string> {
  const metadata = await relayQuery.metadata(pubkey)
  const displayName = metadata === null ? undefined : getDisplayName(metadata)
  const greeting =
    displayName === undefined
      ? `${greetingMessage(now)} (まだkind:0を受信していません)`
      : `${greetingMessage(now)} ${displayName}さん！`
  const [notes, reposts, reactions, allEvents] = await Promise.all([
    countPeriods(relayQuery, { authors: [pubkey], kinds: [1] }, now),
    countPeriods(relayQuery, { authors: [pubkey], kinds: [6] }, now),
    countPeriods(relayQuery, { authors: [pubkey], kinds: [7] }, now),
    countPeriods(relayQuery, { authors: [pubkey] }, now),
  ])

  return (
    `${greeting}\n` +
    'やぶみが把握しているあなたのイベントは以下の通りです。 (day, week, month, total)\n' +
    `投稿(kind: 1): ${formatPeriodCounts(notes)}\n` +
    `リポスト(kind: 6): ${formatPeriodCounts(reposts)}\n` +
    `リアクション(kind: 7): ${formatPeriodCounts(reactions)}\n` +
    `全てのイベント: ${formatPeriodCounts(allEvents)}`
  )
}

async function createRelayStatus(relayQuery: RelayQuery, now: Date): Promise<string> {
  const recentNotes = await relayQuery.scan({
    kinds: [1],
    since: getUnixTime(subDays(now, 1)),
  })
  const users = countUserEvents(recentNotes)
  const [metadata, notes, reposts, reactions, allEvents] = await Promise.all([
    countPeriods(relayQuery, { kinds: [0] }, now),
    countPeriods(relayQuery, { kinds: [1] }, now),
    countPeriods(relayQuery, { kinds: [6] }, now),
    countPeriods(relayQuery, { kinds: [7] }, now),
    countPeriods(relayQuery, {}, now),
  ])
  const thresholds = [1, 2, 10, 50, 100]
    .map(
      (minimum) =>
        `直近24時間でノート(kind: 1)を${minimum}回以上投稿したユーザー数は${
          users.filter((user) => user.count >= minimum).length
        }でした！`
    )
    .join('\n')

  return (
    'やぶみリレーの統計情報です！\n' +
    `${thresholds}\n\n` +
    '全てのユーザーのイベントは以下の通りです。 (day, week, month, total)\n' +
    `メタデータ(kind: 0): ${formatPeriodCounts(metadata)}\n` +
    `投稿(kind: 1): ${formatPeriodCounts(notes)}\n` +
    `リポスト(kind: 6): ${formatPeriodCounts(reposts)}\n` +
    `リアクション(kind: 7): ${formatPeriodCounts(reactions)}\n` +
    `全てのイベント: ${formatPeriodCounts(allEvents)}`
  )
}

export function countUserEvents(events: readonly Event[]): UserEventCount[] {
  const counts = new Map<string, number>()
  for (const event of events) {
    counts.set(event.pubkey, (counts.get(event.pubkey) ?? 0) + 1)
  }
  return [...counts].map(([pubkey, count]) => ({ pubkey, count })).sort((a, b) => b.count - a.count)
}

export async function generateRanking(
  users: readonly UserEventCount[],
  relayQuery: RelayQuery
): Promise<string> {
  const headers = [
    '🥇',
    '🥈',
    '🥉',
    '④',
    '⑤',
    '⑥',
    '⑦',
    '⑧',
    '⑨',
    '⑩',
    '⑪',
    '⑫',
    '⑬',
    '⑭',
    '⑮',
    '⑯',
    '⑰',
    '⑱',
    '⑲',
    '⑳',
  ]
  const rows = await Promise.all(
    users.slice(0, 20).map(async (user, index) => {
      const metadata = await relayQuery.metadata(user.pubkey)
      const displayName = metadata === null ? undefined : getDisplayName(metadata)
      const npub = nip19.npubEncode(user.pubkey)
      return displayName === undefined
        ? `${headers[index]} ${user.count} nostr:${npub}`
        : `${headers[index]} ${user.count} ${displayName} (nostr:${npub})`
    })
  )
  return rows.join('\n')
}

async function countPeriods(
  relayQuery: RelayQuery,
  filter: Filter,
  now: Date
): Promise<PeriodCounts> {
  const [day, week, month, total] = await Promise.all([
    relayQuery.count({ ...filter, since: getUnixTime(subDays(now, 1)) }),
    relayQuery.count({ ...filter, since: getUnixTime(subWeeks(now, 1)) }),
    relayQuery.count({ ...filter, since: getUnixTime(subMonths(now, 1)) }),
    relayQuery.count(filter),
  ])
  return { day, week, month, total }
}

function formatPeriodCounts(counts: PeriodCounts): string {
  return `${counts.day}, ${counts.week}, ${counts.month}, ${counts.total}`
}

function getDisplayName(metadata: Event): string | undefined {
  if (!verifyEvent(metadata)) {
    return undefined
  }

  try {
    const value: unknown = JSON.parse(metadata.content)
    if (typeof value !== 'object' || value === null) {
      return undefined
    }
    const record = value as Record<string, unknown>
    const displayName = record.display_name ?? record.displayName
    return typeof displayName === 'string'
      ? toSafeDisplayName(displayName, metadata.pubkey)
      : undefined
  } catch {
    return undefined
  }
}

function regexMatch(pattern: RegExp): (content: string) => RegExpMatchArray | null {
  return (content) => content.match(pattern)
}
