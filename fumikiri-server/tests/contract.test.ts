// Checks a server against schema/remote.v1.md. Without FUMIKIRI_TEST_URL it starts fumikiri-server and checks that.
// It overwrites the document at the URL.

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createUsageServer } from '../server.ts'

const external = process.env['FUMIKIRI_TEST_URL']
const key = external === undefined ? 'test-key' : process.env['FUMIKIRI_TEST_KEY'] || undefined
let url = external ?? ''
let stop = async (): Promise<void> => {}

before(async () => {
  if (external !== undefined) return
  const dataDir = await mkdtemp(join(tmpdir(), 'fumikiri-server-'))
  const server = createUsageServer({ dataDir, key })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/claude-code`
  stop = async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dataDir, { recursive: true })
  }
})
after(() => stop())

type Document = { windows: Record<string, object> } & Record<string, unknown>

// A server may delete a document once every window in it has reset, so these reset later.
const iso = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString()
const usageWindow = (percentUsed: number) => ({ percentUsed, resetsAt: iso(4), observedAt: iso(0) })
const usage = (percentUsed: number, more: object = {}): Document => ({
  schemaVersion: 1,
  updatedAt: iso(0),
  windows: { five_hour: usageWindow(percentUsed) },
  ...more,
})

const authorization = (k = key): Record<string, string> => (k === undefined ? {} : { Authorization: `Bearer ${k}` })
const options = { redirect: 'manual' } as const

const get = (headers = authorization()): Promise<Response> => fetch(url, { ...options, headers })

const put = (document: unknown, headers = authorization()): Promise<Response> =>
  fetch(url, { ...options, method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(document) })

async function store(document: unknown): Promise<void> {
  const response = await put(document)
  assert.ok(response.ok, `PUT answered ${response.status}: ${await response.text()}`)
}

/** Waits for the document, because the contract lets a server be slow to return what it stored. */
async function expectStored(document: unknown): Promise<void> {
  const end = Date.now() + 10_000
  for (;;) {
    const response = await get()
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\s*(;|$)/i)
    const stored = await response.json()
    try {
      assert.deepEqual(stored, document)
      return
    } catch (error) {
      if (Date.now() > end) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

test('PUT stores a document and GET returns it', async () => {
  const document = usage(7.5)
  await store(document)
  await expectStored(document)
})

test('PUT replaces the whole document without merging', async () => {
  await store({ ...usage(10), windows: { five_hour: usageWindow(10), seven_day: usageWindow(20) }, note: 'old' })
  const document = { ...usage(5), windows: { seven_day: usageWindow(3) } }
  await store(document)
  await expectStored(document)
})

test('fields and windows the server does not know come back', async () => {
  const document = usage(30, { later: { nested: [1, null, '踏切'] } })
  document.windows = { five_hour: { ...usageWindow(30), label: 'x' }, a_new_window: usageWindow(1) }
  await store(document)
  await expectStored(document)
})

test('accepts a body of 64 KiB', async () => {
  const document = usage(40, { padding: '' })
  document['padding'] = 'x'.repeat(64 * 1024 - Buffer.byteLength(JSON.stringify(document)))
  await store(document)
  await expectStored(document)
})

test('never returns a half-written document', async () => {
  const documents = Array.from({ length: 10 }, (_, i) => usage(i, { padding: String(i).repeat(20_000 + i) }))
  await store(documents[0])
  await expectStored(documents[0])
  const seen: Promise<unknown>[] = []
  const puts = documents.map(async document => {
    seen.push(get().then(response => response.json()))
    await store(document)
    seen.push(get().then(response => response.json()))
  })
  await Promise.all(puts)
  for (const document of await Promise.all(seen)) {
    assert.ok(documents.some(d => JSON.stringify(d.windows) === JSON.stringify((document as Document).windows) && d['padding'] === (document as Document)['padding']))
  }
})

test('refuses a missing or wrong key, and stores nothing', { skip: key === undefined && 'no key was given' }, async () => {
  const document = usage(50)
  await store(document)
  for (const headers of [authorization('not-the-key'), {}] as Record<string, string>[]) {
    assert.ok([401, 403].includes((await get(headers)).status), 'GET')
    assert.ok([401, 403].includes((await put(usage(99), headers)).status), 'PUT')
  }
  await expectStored(document)
})

test('ignores a key it does not need', { skip: key !== undefined && 'a key was given' }, async () => {
  await store(usage(60))
  assert.equal((await get(authorization('some-key'))).status, 200)
})
