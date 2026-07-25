import assert from 'node:assert/strict'
import { it } from 'node:test'

import { main } from '@/app.js'

it('app moduleをimportしてもBotを起動しない', () => {
  assert.equal(typeof main, 'function')
})
