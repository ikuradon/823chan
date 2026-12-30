import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as Sentry from '@sentry/node'
import { AxiosError, AxiosHeaders } from 'axios'

import { createReportingLogger, initSentry } from '@/adapters/error-reporter.js'
import { toSafeDetails } from '@/core/safe-error.js'

const SECRET = '利用者の文'

function requestError(): AxiosError {
  const error = new AxiosError('Request failed with status code 500', 'ERR_BAD_RESPONSE', {
    url: `https://api.example/secret-path?q=${SECRET}`,
    data: SECRET,
    headers: new AxiosHeaders(),
  })
  error.status = 500
  return error
}

describe('errorの記録', () => {
  it('決まった項目だけを残し、要求の中身を記録しない', () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), {
      command: { name: 'set', args: [SECRET] },
    })
    let parseError: unknown
    try {
      JSON.parse(`${SECRET} {`)
    } catch (error) {
      parseError = error
    }
    const wrapped = new Error('失敗 https://tile.example/secret-path/1.png', { cause })
    const aggregate = new AggregateError([requestError()], 'まとめ')
    assert.equal((toSafeDetails(aggregate) as { errors: unknown[] }).errors.length, 1)
    const details = [
      aggregate,
      requestError(),
      wrapped,
      parseError,
      { eventId: 'id', error: requestError() },
    ]
    const safe = details.map(toSafeDetails)

    assert.doesNotMatch(JSON.stringify(safe), /利用者|secret-path/)
    assert.match(JSON.stringify(safe), /失敗 https:\/\/tile\.example/)
    const [, request, withCause, , nested] = safe as [
      unknown,
      Record<string, unknown>,
      { cause: Record<string, unknown> },
      unknown,
      { eventId: string; error: Record<string, unknown> },
    ]
    assert.equal(request.message, 'Request failed with status code 500')
    assert.equal(request.code, 'ERR_BAD_RESPONSE')
    assert.equal(request.status, 500)
    assert.match(String(request.stack), /error-reporter\.test/)
    assert.equal(withCause.cause.message, 'connect ECONNREFUSED')
    assert.equal(nested.eventId, 'id')
    assert.equal(nested.error.status, 500)
  })

  it('記録したerrorを報告し、同じものは10分に1度にする', () => {
    let now = 0
    const reported: string[] = []
    const logged: string[] = []
    const logger = createReportingLogger(
      { info: () => undefined, error: (message) => logged.push(message) },
      (message) => reported.push(message),
      () => now
    )
    logger.error('a', new Error())
    logger.error('a', new Error())
    logger.error('b', { eventId: 'id', error: new Error() })
    logger.error('c', { state: 'backoff' })
    now += 10 * 60 * 1_000
    logger.error('a', new Error())
    assert.deepEqual(reported, ['a', 'b', 'a'])
    assert.equal(logged.length, 5)
  })

  it('Sentryへ送る内容に、要求の中身とURLのpathを入れない', async () => {
    const sent: string[] = []
    initSentry('https://key@sentry.example/1', {
      // このtest自身のsourceを引用させない
      integrations: (defaults) => defaults.filter(({ name }) => name !== 'ContextLines'),
      transport: () => ({
        send: async (envelope) => {
          sent.push(JSON.stringify(envelope))
          return {}
        },
        flush: async () => true,
      }),
    })
    Sentry.addBreadcrumb({
      category: 'http',
      data: {
        url: `https://api.example/secret-path?q=${SECRET}`,
        'http.query': `q=${SECRET}`,
        status_code: 200,
      },
    })
    const logger = createReportingLogger({ info: () => undefined, error: () => undefined })
    logger.error('処理に失敗しました', { eventId: 'id', error: requestError() })
    Sentry.startSpan({ name: 'job' }, () =>
      Sentry.startSpan(
        {
          name: `GET https://api.example/secret-path?q=${SECRET}`,
          attributes: { 'url.full': `https://api.example/secret-path?q=${SECRET}` },
        },
        () => undefined
      )
    )
    await Sentry.close(1_000)

    const text = sent.join('\n')
    assert.match(text, /処理に失敗しました/)
    assert.match(text, /Request failed with status code 500/)
    assert.match(text, /"status_code":200/)
    assert.match(text, /GET https:\/\/api\.example"/)
    assert.doesNotMatch(text, /利用者|%E5%88%A9|secret-path/)
  })
})
