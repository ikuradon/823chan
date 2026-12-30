import { addDays, format } from 'date-fns'

import { defineCommand, type CommandDefinition } from '@/core/command.js'
import type { PersonalDataSource } from '@/core/personal-data.js'
import type { KeyValueStore } from '@/ports/external-services.js'

export interface AccessCommandDependencies {
  keyValueStore?: KeyValueStore
  adminHex: string
}

/** 期限を過ぎた許可証を残しておく時間。読む側の時計のずれに備える。 */
const PASSPORT_GRACE_MS = 24 * 60 * 60 * 1_000

type PushKind = 'NOTE' | 'DM' | 'CHANNEL_MESSAGE' | 'ZAP'

export function createAccessCommands(dependencies: AccessCommandDependencies): CommandDefinition[] {
  return [
    defineCommand({
      name: 'passport',
      help: {
        group: 'あなたの設定と記録',
        usage: 'passport|許可証|パス',
        description: '国外から書き込むための許可証を発行します！',
      },
      match: regexMatch(/(\bpassport\b|許可証|パス)/i),
      handle: async (context) => {
        let message = '正しく処理できませんでした…'
        if (dependencies.keyValueStore !== undefined) {
          const { keyValueStore } = dependencies
          const key = passportKey(context.event.pubkey)
          const now = context.clock.now()
          let expiresAt = addDays(now, 7).getTime()
          try {
            const current = Number(await keyValueStore.get(key))
            if (current > expiresAt && !Number.isNaN(new Date(current).getTime())) {
              // もっと長い許可証があれば、縮めずにそのまま使う
              expiresAt = current
            } else {
              const lifetimeMs = expiresAt - now.getTime() + PASSPORT_GRACE_MS
              await keyValueStore.set(key, expiresAt, lifetimeMs)
            }
            message =
              '通行許可証を発行しました！\n' +
              `${format(expiresAt, 'yyyy-MM-dd HH:mm')} まで国外から書き込み可能になります！`
          } catch {
            // 書き込みに失敗したときは既定の失敗メッセージを返す
          }
        }
        await context.reply(message)
        return 'handled'
      },
    }),
    defineCommand({
      name: 'push-settings',
      help: {
        group: 'あなたの設定と記録',
        usage: 'push (note|dm|channel|zap) (enable|disable)',
        description: 'やぶみ通知の設定を変更します！',
      },
      match(content) {
        const match = content.match(/\bpush\s(.+)/i)
        if (match === null) return null
        const [rawKind = '', ...rawValue] = match[1].split(' ')
        return {
          kind: parsePushKind(rawKind),
          value: rawValue.join(' '),
        }
      },
      handle: async (context, match) => {
        try {
          if (match.kind === null || dependencies.keyValueStore === undefined) {
            await context.reply('問題が発生しました…')
            return 'handled'
          }

          const enabled = parseBoolean(match.value)
          const { eventKind, label } = pushKindDetails(match.kind)
          // 利用者が選んだ設定なので、期限はつけない
          await dependencies.keyValueStore.set(
            pushKey(context.event.pubkey, eventKind),
            Number(enabled)
          )
          await context.reply(
            `${label}の通知を${enabled ? '有効化しました！' : '無効化しました！'}`
          )
        } catch {
          await context.reply('問題が発生しました…')
        }
        return 'handled'
      },
    }),
    defineCommand({
      name: 'reboot',
      match: regexMatch(/(\breboot\b|再起動)/i),
      handle: async (context) => {
        if (dependencies.adminHex.length > 0 && context.event.pubkey === dependencies.adminHex) {
          await context.reply('💤')
          context.requestShutdown()
        } else {
          await context.reply('誰？')
        }
        return 'handled'
      },
    }),
  ]
}

const PUSH_EVENT_KINDS = [1, 4, 42, 9735]

function passportKey(pubkey: string): string {
  return `passport-${pubkey}`
}

function pushKey(pubkey: string, eventKind: number): string {
  return `push-${pubkey}-${eventKind}`
}

export function createAccessPersonalData(keyValueStore: KeyValueStore): PersonalDataSource {
  const keysOf = (pubkey: string) => [
    passportKey(pubkey),
    ...PUSH_EVENT_KINDS.map((kind) => pushKey(pubkey, kind)),
  ]
  return {
    labels: ['通知の設定', '許可証'],
    notice: '許可証も終わるので、国外からは書き込めなくなります…',
    describe: async ({ event: { pubkey } }) => {
      const [passport, ...settings] = await Promise.all(
        keysOf(pubkey).map((key) => keyValueStore.get(key))
      )
      const count = settings.filter((setting) => setting !== null).length
      return [
        ...(count === 0 ? [] : [`通知の設定 ${count}つ`]),
        ...(passport === null ? [] : ['許可証']),
      ]
    },
    external: {
      holders: async () => {
        const keys = [
          ...(await keyValueStore.keys(passportKey(''))),
          ...(await keyValueStore.keys('push-')),
        ]
        return keys.flatMap((key) => {
          const pubkey = /^(?:passport|push)-([0-9a-f]{64})(?:-|$)/.exec(key)?.[1]
          return pubkey !== undefined && keysOf(pubkey).includes(key) ? [pubkey] : []
        })
      },
      erase: (pubkey) => keyValueStore.delete(keysOf(pubkey)),
    },
  }
}

export function parseBoolean(input: string | number): boolean {
  if (typeof input === 'number') {
    if (input === 1) return true
    if (input === 0) return false
  } else {
    if (/^(enable|on|true|1)$/i.test(input)) return true
    if (/^(disable|off|false|0)$/i.test(input)) return false
  }
  throw new Error('booleanとして解釈できません')
}

function parsePushKind(input: string): PushKind | null {
  if (/^(note|1)$/i.test(input)) return 'NOTE'
  if (/^(dm|4)$/i.test(input)) return 'DM'
  if (/^(channel|42)$/i.test(input)) return 'CHANNEL_MESSAGE'
  if (/^(zap|9735)$/i.test(input)) return 'ZAP'
  return null
}

function pushKindDetails(kind: PushKind): { eventKind: number; label: string } {
  switch (kind) {
    case 'NOTE':
      return { eventKind: 1, label: 'ノート' }
    case 'DM':
      return { eventKind: 4, label: 'DM' }
    case 'CHANNEL_MESSAGE':
      return { eventKind: 42, label: 'GROUP CHAT' }
    case 'ZAP':
      return { eventKind: 9735, label: 'Zap' }
  }
}

function regexMatch(pattern: RegExp): (content: string) => RegExpMatchArray | null {
  return (content) => content.match(pattern)
}
