// Sharing readings with other machines through a server.

import type { HttpInit, On } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { mergeStored, parseStored, storedReadings } from '../core/remote.ts'
import { STOPPED } from '../text.ts'
import { limit, request as send, SPAN, T0, typed, world } from './world.ts'

// The tests run with this, but the type declarations of Claude Code leave it out.
declare function setTimeout(run: () => void, ms: number): unknown

const URL = 'https://usage.example.com/claude-code'
const MINUTE = 60_000
const iso = (ms: number): string => new Date(ms).toISOString()
const window = (percentUsed: number, at: number, resetsAt = T0 + SPAN) => ({ percentUsed, resetsAt: iso(resetsAt), observedAt: iso(at) })
const document = (windows: object, more: object = {}) => ({ schemaVersion: 1, updatedAt: iso(T0), windows, ...more })
type Body = { windows: Record<string, { percentUsed: number }> }

/** Sends a request, and gives the write that follows the response time to finish: the response does not wait for it. */
async function request($: unknown): Promise<{ answer: string }> {
  const result = await send($)
  await new Promise<void>(resolve => setTimeout(resolve, 30))
  return result
}

/** A server that stores one document. */
function server(on: On, stored?: unknown) {
  const s = {
    body: stored === undefined ? undefined : typeof stored === 'string' ? stored : JSON.stringify(stored),
    requests: [] as { url: string; method: string; init: HttpInit }[],
    /** Answers every request with this status instead. 0 stands for a server that cannot be reached. */
    status: undefined as number | undefined,
    methods: () => s.requests.map(r => r.method).join(' '),
    parsed: () => JSON.parse(s.body ?? 'null') as Body,
  }
  on('http.fetch', (_$, e) => {
    const method = e.init?.method ?? 'GET'
    s.requests.push({ url: e.url, method, init: e.init ?? {} })
    const reply = (status: number, text = '') => ({ value: { status, ok: status >= 200 && status < 300, headers: {}, text } })
    if (s.status === 0) return { deny: 'unreachable' }
    if (s.status !== undefined) return reply(s.status, s.body)
    if (method === 'PUT') {
      s.body = String(e.init?.body)
      return reply(204)
    }
    return s.body === undefined ? reply(404) : reply(200, s.body)
  })
  return s
}

const shared = { options: { remoteUrl: URL, remoteKey: 'saved-key' } }

describe('reading from the server', () => {
  test('holds the first request on usage from another machine', shared, async ($, on) => {
    const w = world(on, [[limit('five_hour', 3, T0 + 6 * SPAN)]])
    server(on, document({ five_hour: window(92, T0 - 1000) }))
    await request($)
    expect(w.sent[0]! >= SPAN && w.sent[0]! < SPAN + 5000).toBe(true)
  })

  test('stops the first request in stop mode', { options: { ...shared.options, mode: 'stop' } }, async ($, on) => {
    const w = world(on, [[]])
    server(on, document({ five_hour: window(92, T0 - 1000) }))
    expect((await request($)).answer.startsWith(STOPPED)).toBe(true)
    expect(w.sent).toEqual([])
  })

  test('passes what it read on to the other sessions of this machine', { options: { ...shared.options, mode: 'stop' } }, async ($, on) => {
    const w = world(on, [[]])
    server(on, document({ five_hour: window(92, T0 - 1000) }))
    await request($)
    expect(w.store.get('readings.v1')).toEqual({ five_hour: { percentUsed: 92, resetsAt: T0 + SPAN, at: T0 - 1000 } })
  })

  test('uses the later of the two readings, whichever side it is on', shared, async ($, on) => {
    const w = world(on, [[limit('five_hour', 10, T0 + SPAN)]])
    w.store.set('readings.v1', { five_hour: { percentUsed: 20, resetsAt: T0 + SPAN, at: T0 - 1 } })
    server(on, document({ five_hour: window(92, T0 - 1000) }))
    await request($)
    expect(w.sent).toEqual([0])
  })

  test('reads once a minute while waiting, and goes on when another machine has newer usage', shared, async ($, on) => {
    const w = world(on, [[limit('five_hour', 3, T0 + 6 * SPAN)]])
    const s = server(on, document({ five_hour: window(92, T0 - 1000) }))
    w.onSleep = async () => {
      if (w.clock.now() - T0 >= 2 * MINUTE) s.body = JSON.stringify(document({ five_hour: window(5, T0 + 2 * MINUTE) }))
    }
    await request($)
    expect(w.sent[0]! >= 2 * MINUTE && w.sent[0]! <= 3 * MINUTE + 10_000).toBe(true)
    expect(s.methods()).toMatch(/^GET GET GET( GET)? GET PUT$/)
  })

  test('does nothing for the next requests, which have their own usage', shared, async ($, on) => {
    world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    const s = server(on)
    for (let i = 0; i < 4; i++) await request($)
    expect(s.methods()).toBe('GET GET PUT')
  })

  test('requests that start together share one read', shared, async ($, on) => {
    const w = world(on, [[]])
    const s = server(on, document({ five_hour: window(92, T0 - 1000) }))
    let reads = -1
    w.onSleep = async () => {
      if (reads < 0) reads = s.requests.length
    }
    await Promise.all([request($), request($), request($)])
    expect(reads).toBe(1)
    expect(w.sent.every(at => at >= SPAN)).toBe(true)
  })

  for (const [what, stored] of Object.entries({
    'a reset that has passed': document({ five_hour: window(99, T0 - 1000, T0 - 1) }),
    'a time of reading in the future': document({ five_hour: window(99, T0 + 1) }),
    'a reset years away': document({ five_hour: window(99, T0 - 1000, Date.UTC(2099, 0, 1)) }),
    'a percentage that is text': document({ five_hour: { ...window(99, T0 - 1000), percentUsed: '99' } }),
    'a date that is not one': document({ five_hour: { ...window(99, T0 - 1000), resetsAt: 'tomorrow' } }),
    'another version': { ...document({ five_hour: window(99, T0 - 1000) }), schemaVersion: 2 },
    'broken JSON': '{"schemaVersion":1,',
    'a web page': '<!DOCTYPE html>',
    null: 'null',
  })) {
    test(`is not held by ${what}`, shared, async ($, on) => {
      const w = world(on, [[limit('five_hour', 7, T0 + SPAN)]])
      server(on, stored)
      await request($)
      await request($)
      expect(w.sent).toEqual([0, 0])
      expect(w.toasts).toEqual([])
    })
  }

  for (const status of [0, 302, 401, 500]) {
    test(`is not held by a server that ${status === 0 ? 'cannot be reached' : `answers ${status}`}, and leaves it alone for a minute`, shared, async ($, on) => {
      const w = world(on, [[limit('five_hour', 7, T0 + SPAN)]])
      const s = server(on, document({ five_hour: window(99, T0 - 1000) }))
      s.status = status
      for (let i = 0; i < 3; i++) await request($)
      expect(w.sent).toEqual([0, 0, 0])
      expect(s.methods()).toBe('GET')
      await w.clock.advance(MINUTE)
      s.status = undefined
      await request($)
      expect(s.methods()).toBe('GET GET PUT')
      expect(s.parsed().windows['five_hour']!.percentUsed).toBe(7)
    })
  }

  test('a 7-day wait with a server fits the time the hook may use', { ...shared, timeoutMs: 120_000 }, async ($, on) => {
    const week = 7 * 24 * 3_600_000
    const w = world(on, [[limit('seven_day', 1, T0 + 2 * week)]])
    server(on, document({ seven_day: window(95, T0 - 1000, T0 + week) }))
    await request($)
    expect(w.sent).toEqual([week])
    expect(w.toasts).toEqual([])
  })

  test('a wait still ends at the reset when the server goes away', shared, async ($, on) => {
    const w = world(on, [[limit('five_hour', 3, T0 + 6 * SPAN)]])
    const s = server(on, document({ five_hour: window(92, T0 - 1000) }))
    w.onSleep = async () => {
      s.status = 0
    }
    await request($)
    expect(w.sent[0]! >= SPAN && w.sent[0]! < SPAN + 5000).toBe(true)
  })
})

describe('writing to the server', () => {
  test('a response does not wait for the server', shared, async ($, on) => {
    world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    let calls = 0
    on('http.fetch', async () => {
      // The read before the request is answered, and the one that belongs to the write never is.
      if (++calls > 1) await new Promise(() => {})
      return { value: { status: 404, ok: false, headers: {}, text: '' } }
    })
    expect((await request($)).answer).toBe('ok')
    expect((await request($)).answer).toBe('ok')
    expect(calls).toBe(2)
  })

  test('sends the percentage, the reset and the time of reading, and nothing else', shared, async ($, on) => {
    world(on, [[limit('five_hour', 7, T0 + SPAN), limit('seven_day', 20, T0 + 2 * SPAN)]])
    const s = server(on)
    await request($)
    expect(s.parsed()).toEqual(document({ five_hour: window(7, T0), seven_day: window(20, T0, T0 + 2 * SPAN) }) as never)
  })

  test('sends a changed value at once, and an unchanged one once a minute', shared, async ($, on) => {
    const w = world(on, [[limit('five_hour', 7, T0 + SPAN)], [limit('five_hour', 7, T0 + SPAN)], [limit('five_hour', 8, T0 + SPAN)]])
    const s = server(on)
    const puts = () => s.requests.filter(r => r.method === 'PUT').length
    await request($)
    await request($)
    expect(puts()).toBe(1)
    await request($)
    expect(puts()).toBe(2)
    await w.clock.advance(MINUTE - 1)
    await request($)
    expect(puts()).toBe(2)
    await w.clock.advance(1)
    await request($)
    expect(puts()).toBe(3)
  })

  test('does not write over a format it does not know', shared, async ($, on) => {
    world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    const s = server(on, { ...document({}), schemaVersion: 2 })
    await request($)
    expect(s.methods().includes('PUT')).toBe(false)
  })

  test('replaces a broken document', shared, async ($, on) => {
    world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    const s = server(on, '{')
    await request($)
    expect(s.parsed().windows['five_hour']!.percentUsed).toBe(7)
  })
})

describe('where the URL and the key come from', () => {
  const authorization = (s: ReturnType<typeof server>) => s.requests.map(r => r.init.headers?.['Authorization'])

  test('off by default', async ($, on) => {
    world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    const s = server(on)
    await request($)
    expect(s.requests).toEqual([])
    expect((await $.command.run(typed(''))).text).toBe('5-hour 7% (threshold 80%)')
  })

  test('the settings, without following redirects', shared, async ($, on) => {
    world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    const s = server(on)
    await request($)
    expect(authorization(s)).toEqual(['Bearer saved-key', 'Bearer saved-key', 'Bearer saved-key'])
    expect(s.requests.every(r => r.url === URL && r.init.redirect === 'manual' && r.init.timeoutMs === 3000)).toBe(true)
  })

  test('no key, no Authorization header', { options: { remoteUrl: URL } }, async ($, on) => {
    world(on, [[]])
    const s = server(on)
    await request($)
    expect(s.requests.map(r => Object.keys(r.init.headers ?? {}))).toEqual([['Accept']])
  })

  test('a key from the environment comes before the one in the settings', shared, async ($, on) => {
    world(on, [[]], 'claude.ai', 'linux', { FUMIKIRI_REMOTE_KEY: 'env-key' })
    const s = server(on)
    await request($)
    expect(authorization(s)).toEqual(['Bearer env-key'])
  })

  test('a URL from the environment never gets the key from the settings', shared, async ($, on) => {
    world(on, [[]], 'claude.ai', 'linux', { FUMIKIRI_REMOTE_URL: 'https://other.example.com/x' })
    const s = server(on)
    await request($)
    expect(s.requests.map(r => r.url)).toEqual(['https://other.example.com/x'])
    expect(authorization(s)).toEqual([undefined])
  })
})

describe('/fumikiri with a server', () => {
  test('says that sharing works, and shows usage from other machines before any request', shared, async ($, on) => {
    world(on, [[]])
    server(on, document({ five_hour: window(42, T0 - 1000) }))
    expect((await $.command.run(typed(''))).text).toMatch(/^5-hour 42% \(threshold 80%\)\nSharing with other machines, last at Jan 1, \d\d:\d\d$/)
  })

  for (const [status, problem] of [
    [0, 'the server could not be reached'],
    [401, 'the server refused the key (401)'],
    [500, 'the server answered 500'],
  ] as const) {
    test(`says what is wrong: ${problem}`, shared, async ($, on) => {
      world(on, [[]])
      server(on).status = status
      expect((await $.command.run(typed(''))).text).toBe(`No usage data yet\nNot sharing with other machines: ${problem}`)
    })
  }

  test('says so when the URL is not one, and sends nothing', { options: { remoteUrl: 'usage.example.com' } }, async ($, on) => {
    world(on, [[]])
    const s = server(on)
    expect((await $.command.run(typed(''))).text).toMatch(/the URL must start with https:\/\/ or http:\/\/$/)
    expect(s.requests).toEqual([])
  })
})

describe('merging', () => {
  const own = (percentUsed: number, at: number) => ({ five_hour: { percentUsed, resetsAt: T0 + SPAN, at } })
  const merge = (stored: object, readings: ReturnType<typeof own>) => mergeStored(parseStored(JSON.stringify(stored)), readings, T0)

  test('takes the later reading of each window', () => {
    const merged = merge(document({ five_hour: window(50, T0 - 10), seven_day: window(60, T0 - 1) }), own(51, T0 - 5))
    expect(merged).toEqual(document({ five_hour: window(51, T0 - 5), seven_day: window(60, T0 - 1) }))
  })

  test('has nothing to write when the server is as new', () => {
    expect(merge(document({ five_hour: window(50, T0 - 5) }), own(50, T0 - 5))).toBe(undefined)
    expect(merge(document({ five_hour: window(50, T0 - 4) }), own(51, T0 - 5))).toBe(undefined)
  })

  test('keeps what it does not know, and drops windows that have reset or cannot be used', () => {
    const stored = document(
      {
        five_hour: { ...window(50, T0 - 10), label: 'x' },
        seven_day: window(99, T0 - 10, Date.UTC(2099, 0, 1)),
        new_window: { ...window(1, T0 - 10), more: 1 },
        old_window: window(1, T0 - 10, T0),
      },
      { extra: [1] },
    )
    expect(merge(stored, own(51, T0))).toEqual(
      document({ five_hour: { ...window(51, T0), label: 'x' }, new_window: { ...window(1, T0 - 10), more: 1 } }, { extra: [1] }),
    )
  })

  test('accepts the longest time each window can have left', () => {
    const hour = 3_600_000
    const stored = parseStored(JSON.stringify(document({ five_hour: window(1, T0, T0 + 5 * hour), seven_day: window(1, T0, T0 + 168 * hour) })))
    expect(Object.keys(storedReadings(stored, T0))).toEqual(['five_hour', 'seven_day'])
  })
})
