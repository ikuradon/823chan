import { MeiliSearch } from 'meilisearch'

import type { NoteSearch } from '@/ports/external-services.js'

export interface NoteIndex {
  search(
    query: string,
    options: { filter: string[]; limit: number }
  ): Promise<{ hits: readonly { id: unknown }[] }>
}

export class MeilisearchNoteSearch implements NoteSearch {
  private readonly index: NoteIndex

  constructor(host: string, apiKey: string | undefined, indexName: string, index?: NoteIndex) {
    this.index =
      index ??
      new MeiliSearch({
        host,
        ...(apiKey === undefined ? {} : { apiKey }),
      }).index<{ id: unknown }>(indexName)
  }

  async search(keyword: string): Promise<readonly string[]> {
    const result = await this.index.search(`"${keyword}"`, {
      filter: ['kind = 1'],
      limit: 5,
    })

    return result.hits
      .map((hit) => hit.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
  }
}
