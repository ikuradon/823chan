import * as emoji from 'node-emoji'

import type { ReactionProvider } from '@/ports/external-services.js'

export class EmojiReactionProvider implements ReactionProvider {
  randomEmoji(): string {
    return emoji.random().emoji
  }
}
