// Checks what fumikiri-server does beyond the contract, or what the contract leaves to the server.

import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createUsageServer } from '../server.ts'

async function folder(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'fumikiri-server-'))
  t.after(() => rm(dir, { recursive: true }))
  return dir
}

async function listen(t: TestContext, dataDir: string, key?: string): Promise<string> {
  const server = createUsageServer({ dataDir, key })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const time = '2027-01-01T00:00:00.000Z'
const good = { schemaVersion: 1, updatedAt: time, windows: { five_hour: { percentUsed: 7, resetsAt: time, observedAt: time } } }
const put = (url: string, body: string | Uint8Array<ArrayBuffer>) => fetch(url, { method: 'PUT', body })

test('answers 404 until something is stored, and keeps each name apart', async t => {
  const base = await listen(t, await folder(t))
  assert.equal((await fetch(`${base}/claude-code`)).status, 404)
  assert.equal((await put(`${base}/claude-code`, JSON.stringify(good))).status, 204)
  assert.equal((await fetch(`${base}/claude-code`)).status, 200)
  assert.equal((await fetch(`${base}/other`)).status, 404)
})

test('keeps documents across a restart, with nothing left beside them', async t => {
  const dir = await folder(t)
  const body = `${JSON.stringify(good, null, 2)}\n`
  await put(`${await listen(t, dir)}/claude-code`, body)
  const response = await fetch(`${await listen(t, dir)}/claude-code`)
  assert.equal(await response.text(), body)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await readdir(dir), ['claude-code.json'])
})

test('refuses a body that is not a usage document, and keeps the old one', async t => {
  const url = `${await listen(t, await folder(t))}/claude-code`
  await put(url, JSON.stringify(good))
  const window = good.windows.five_hour
  const bad = [
    '',
    '{',
    'null',
    '[]',
    JSON.stringify({ ...good, schemaVersion: 2 }),
    JSON.stringify({ ...good, updatedAt: 'today' }),
    JSON.stringify({ ...good, windows: [] }),
    JSON.stringify({ ...good, windows: { five_hour: { ...window, percentUsed: '7' } } }),
    JSON.stringify({ ...good, windows: { five_hour: { ...window, percentUsed: -1 } } }),
    JSON.stringify({ ...good, windows: { five_hour: { ...window, resetsAt: undefined } } }),
    new Uint8Array([0x22, 0xff, 0x22]),
  ]
  for (const body of bad) assert.equal((await put(url, body)).status, 400, String(body))
  assert.deepEqual(await (await fetch(url)).json(), good)
})

test('refuses a body over 64 KiB', async t => {
  const url = `${await listen(t, await folder(t))}/claude-code`
  assert.equal((await put(url, JSON.stringify({ ...good, padding: 'x'.repeat(64 * 1024) }))).status, 413)
  assert.equal((await fetch(url)).status, 404)
})

test('refuses other methods and other paths', async t => {
  const base = await listen(t, await folder(t))
  assert.equal((await fetch(`${base}/claude-code`, { method: 'DELETE' })).status, 405)
  for (const path of ['/', '/a/b', '/Claude-Code', '/..%2fsecret', '/a.json']) {
    assert.equal((await put(`${base}${path}`, JSON.stringify(good))).status, 404, path)
  }
})

test('checks the key before anything else', async t => {
  const base = await listen(t, await folder(t), 'right')
  const status = async (authorization?: string) => (await fetch(`${base}/claude-code`, { headers: authorization ? { authorization } : {} })).status
  assert.equal(await status(), 401)
  assert.equal(await status('Bearer wrong'), 401)
  assert.equal(await status('Basic right'), 401)
  assert.equal(await status('Bearer right'), 404)
})
