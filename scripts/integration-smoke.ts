import { MempoolBlockHeightProvider } from '@/adapters/http/block-height.js'
import { ArgusNoteSearch } from '@/adapters/http/argus-search.js'
import { createHttpClient } from '@/adapters/http/client.js'
import { CoinGeckoCurrencyRateProvider } from '@/adapters/http/currency-rates.js'
import { HttpHealthcheck } from '@/adapters/http/healthcheck.js'
import { GsiLocationProvider } from '@/adapters/http/location.js'
import { NostrRelayClient } from '@/adapters/nostr-relay.js'
import { StrfryRelayQuery } from '@/adapters/strfry.js'
import { loadConfig } from '@/config/environment.js'
import { Redis } from 'ioredis'

const targets = new Set(
  (process.env.INTEGRATION_TARGETS ?? 'http,process,relay,search,redis,healthcheck')
    .split(',')
    .map((target) => target.trim())
    .filter((target) => target.length > 0)
)
const config = loadConfig()
const http = createHttpClient()

if (targets.has('http')) {
  const blockHeight = await new MempoolBlockHeightProvider(http).getBlockHeight()
  const rates = await new CoinGeckoCurrencyRateProvider(http).getRates()
  const location = await new GsiLocationProvider(http).find('東京駅')
  console.log('HTTP adapters OK', { blockHeight, rates, location })
}

if (targets.has('process')) {
  const eventCount = await new StrfryRelayQuery(config.strfryExecutable).count({})
  console.log('Process adapters OK', { eventCount })
}

if (targets.has('relay')) {
  const relay = new NostrRelayClient(config.relayUrl)
  const connectionTimeout = setTimeout(() => {
    relay.close()
  }, 10_000)
  try {
    await relay.connect()
    if (relay.getStatus().state !== 'connected') {
      throw new Error('Relay connection state is not connected')
    }
  } finally {
    clearTimeout(connectionTimeout)
    relay.close()
  }
  console.log('Relay connection OK')
}

if (targets.has('search')) {
  const result = await new ArgusNoteSearch(http, config.searchApiUrl).search('integration-smoke')
  if (result.status !== 'found') {
    throw new Error(`note search failed: ${result.status}`)
  }
  console.log('Note search OK', { resultCount: result.noteIds.length })
}

if (targets.has('redis') && config.redisUrl !== undefined) {
  const redis = new Redis(config.redisUrl)
  try {
    await redis.ping()
    console.log('Redis OK')
  } finally {
    await redis.quit()
  }
}

if (targets.has('healthcheck') && config.healthcheckUrl !== undefined) {
  await new HttpHealthcheck(http, config.healthcheckUrl).ping()
  console.log('Healthcheck OK')
}
