import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'
import { describe, it } from 'node:test'

const forbiddenFeatureImports = [
  'axios',
  'ioredis',
  'meilisearch',
  'staticmaps',
  'node:fs',
  'node:child_process',
  'nostr-tools/relay',
]

describe('architecture boundaries', () => {
  it('featureがconcrete I/O dependencyをimportしない', () => {
    for (const file of typescriptFiles(new URL('./features', import.meta.url))) {
      const source = readFileSync(file, 'utf8')
      for (const dependency of forbiddenFeatureImports) {
        assert.doesNotMatch(source, new RegExp(`from ['"]${escapeRegExp(dependency)}`), file)
      }
    }
  })

  it('coreが外部I/O dependencyをimportしない', () => {
    for (const file of typescriptFiles(new URL('./core', import.meta.url))) {
      const source = readFileSync(file, 'utf8')
      assert.doesNotMatch(
        source,
        /from ['"](axios|ioredis|meilisearch|staticmaps|node:fs|node:child_process|nostr-tools\/relay)/,
        file
      )
    }
  })

  it('production sourceにexplicit anyや同期child process呼び出しがない', () => {
    for (const file of typescriptFiles(new URL('.', import.meta.url)).filter(
      (path) => !path.endsWith('.test.ts')
    )) {
      const source = readFileSync(file, 'utf8')
      assert.doesNotMatch(source, /\bany\b/, file)
      assert.doesNotMatch(source, /\bexecFileSync\b|\bexecSync\b|\bspawnSync\b/, file)
    }
  })
})

function typescriptFiles(directoryUrl: URL): string[] {
  const directory = directoryUrl.pathname
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      return typescriptFiles(new URL(`file://${path}/`))
    }
    return extname(entry.name) === '.ts' ? [path] : []
  })
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
