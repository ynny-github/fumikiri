// Checks the MCP endpoint, /<name>/mcp.

import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createUsageServer } from '../server.ts'

const MODERN = '2026-07-28'
const KEY = 'right'

async function start(t: TestContext): Promise<{ base: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'fumikiri-server-'))
  const server = createUsageServer({ dataDir: dir, key: KEY })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(dir, { recursive: true })
  })
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, dir }
}

type Headers = Record<string, string | undefined>
type Reply = { status: number; headers: globalThis.Headers; body: any }

/** An undefined header is left out. */
async function post(url: string, body: unknown, headers: Headers = {}): Promise<Reply> {
  const all = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }
  const given = Object.entries(all).filter((h): h is [string, string] => h[1] !== undefined)
  const response = await fetch(url, { method: 'POST', headers: given, body: typeof body === 'string' ? body : JSON.stringify(body) })
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text === '' ? undefined : JSON.parse(text) }
}

const meta = { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} }

function modern(url: string, method: string, params: Record<string, unknown> = {}, headers: Headers = {}): Promise<Reply> {
  const name = params['name'] as string | undefined
  return post(
    url,
    { jsonrpc: '2.0', id: 1, method, params: { _meta: meta, ...params } },
    { 'mcp-protocol-version': MODERN, 'mcp-method': method, 'mcp-name': name, ...headers },
  )
}

const legacy = (url: string, method: string, params: object = {}, version: string | undefined = '2025-11-25') =>
  post(url, { jsonrpc: '2.0', id: 1, method, params }, { 'mcp-protocol-version': version })

const call = (url: string) => modern(url, 'tools/call', { name: 'get_usage', arguments: {} })

const iso = (hours: number): string => new Date(Date.now() + hours * 3_600_000).toISOString()
const usage = (windows: object): object => ({ schemaVersion: 1, updatedAt: iso(0), windows })

async function store(url: string, document: object): Promise<void> {
  const response = await fetch(url, { method: 'PUT', headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify(document) })
  assert.equal(response.status, 204)
}

test('get_usage returns the usage of the name in the URL, and marks windows that have reset', async t => {
  const { base } = await start(t)
  const old = { percentUsed: 82, resetsAt: iso(-1), observedAt: iso(-3) }
  const current = { percentUsed: 31, resetsAt: iso(90), observedAt: iso(-3) }
  await store(`${base}/work`, usage({ five_hour: { ...old, secret: 'x' }, seven_day: current }))
  await store(`${base}/home`, usage({ seven_day: { ...current, percentUsed: 5 } }))

  const { status, headers, body } = await call(`${base}/work/mcp`)
  assert.equal(status, 200)
  assert.equal(headers.get('content-type'), 'application/json')
  assert.equal(headers.get('cache-control'), 'no-store')
  assert.equal(body.result.resultType, 'complete')
  assert.equal(body.result.isError, undefined)
  const { checkedAt, note, ...rest } = body.result.structuredContent
  assert.deepEqual(rest, {
    name: 'work',
    stored: true,
    windows: { five_hour: { ...old, hasReset: true }, seven_day: { ...current, hasReset: false } },
  })
  assert.ok(Math.abs(Date.now() - Date.parse(checkedAt)) < 60_000)
  assert.match(note, /out of date: five_hour\.$/)
  assert.deepEqual(JSON.parse(body.result.content[0].text), body.result.structuredContent)

  const home = (await call(`${base}/home/mcp`)).body.result.structuredContent
  assert.equal(home.name, 'home')
  assert.equal(home.windows.seven_day.percentUsed, 5)
  assert.equal('note' in home, false)
})

test('get_usage says so when nothing is stored, and creates nothing', async t => {
  const { base, dir } = await start(t)
  const { result } = (await call(`${base}/work/mcp`)).body
  assert.equal(result.isError, undefined)
  const { stored, windows, note } = result.structuredContent
  assert.deepEqual({ stored, windows, note }, { stored: false, windows: {}, note: 'No usage is stored for this name yet.' })
  assert.deepEqual(await readdir(dir), [])
})

test('get_usage reports a broken document as an error, without showing it', async t => {
  const { base, dir } = await start(t)
  t.mock.method(console, 'error', () => {})
  await writeFile(join(dir, 'work.json'), '{"broken')
  const { result } = (await call(`${base}/work/mcp`)).body
  assert.equal(result.isError, true)
  assert.deepEqual(result.content, [{ type: 'text', text: 'The stored usage could not be read.' }])
})

test('offers one tool, marked as read-only', async t => {
  const { base } = await start(t)
  for (const { body } of [await modern(`${base}/work/mcp`, 'tools/list'), await legacy(`${base}/work/mcp`, 'tools/list')]) {
    assert.equal(body.result.tools.length, 1)
    assert.equal(body.result.tools[0].name, 'get_usage')
    assert.equal(body.result.tools[0].annotations.readOnlyHint, true)
  }
})

test('serves 2026-07-28 without a handshake', async t => {
  const url = `${(await start(t)).base}/work/mcp`
  const { result } = (await modern(url, 'server/discover')).body
  assert.deepEqual(result.supportedVersions, [MODERN, '2025-11-25', '2025-06-18'])
  assert.deepEqual(result.capabilities, { tools: {} })
  assert.equal(typeof result.ttlMs, 'number')

  const base64 = `=?base64?${Buffer.from('get_usage').toString('base64')}?=`
  assert.equal((await modern(url, 'tools/call', { name: 'get_usage' }, { 'mcp-name': base64 })).status, 200)
})

test('serves older versions after initialize, without a session', async t => {
  const url = `${(await start(t)).base}/work/mcp`
  const negotiated = async (protocolVersion: string): Promise<string> => {
    const { headers, body } = await post(url, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: {} } })
    assert.equal(headers.get('mcp-session-id'), null)
    return body.result.protocolVersion
  }
  assert.equal(await negotiated('2025-11-25'), '2025-11-25')
  assert.equal(await negotiated('2025-06-18'), '2025-06-18')
  assert.equal(await negotiated('2025-03-26'), '2025-11-25')

  const notified = await post(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-11-25' })
  assert.deepEqual([notified.status, notified.body], [202, undefined])
  assert.deepEqual((await legacy(url, 'ping')).body.result, {})
  const called = await legacy(url, 'tools/call', { name: 'get_usage' }, '2025-06-18')
  assert.equal(called.body.result.structuredContent.stored, false)
  assert.equal('resultType' in called.body.result, false)
})

test('needs the key', async t => {
  const { base } = await start(t)
  await store(`${base}/work`, usage({}))
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_usage' } }
  for (const authorization of [undefined, 'Bearer wrong', 'Basic right']) {
    const { status, headers, body } = await post(`${base}/work/mcp`, list, { authorization, 'mcp-protocol-version': '2025-11-25' })
    assert.equal(status, 401)
    assert.equal(headers.get('www-authenticate'), 'Bearer')
    assert.deepEqual(body, { error: 'The key is missing or wrong' })
  }
})

test('refuses web pages by their Origin, on the MCP URL only', async t => {
  const { base } = await start(t)
  for (const origin of ['https://example.com', base, 'null']) {
    assert.equal((await modern(`${base}/work/mcp`, 'tools/list', {}, { origin })).status, 403, origin)
  }
  assert.equal((await fetch(`${base}/work`, { headers: { authorization: `Bearer ${KEY}`, origin: 'https://example.com' } })).status, 404)
})

test('cannot write', async t => {
  const { base, dir } = await start(t)
  await store(`${base}/work`, usage({}))
  const before = await readFile(join(dir, 'work.json'), 'utf8')
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const body = method === 'GET' ? null : JSON.stringify(usage({ five_hour: { percentUsed: 1, resetsAt: iso(1), observedAt: iso(0) } }))
    const response = await fetch(`${base}/work/mcp`, { method, headers: { authorization: `Bearer ${KEY}` }, body })
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'POST')
  }
  assert.deepEqual(await readdir(dir), ['work.json'])
  assert.equal(await readFile(join(dir, 'work.json'), 'utf8'), before)
})

test('keeps a document named mcp apart', async t => {
  const { base } = await start(t)
  await store(`${base}/mcp`, usage({}))
  assert.equal((await call(`${base}/mcp/mcp`)).body.result.structuredContent.stored, true)
  assert.equal((await call(`${base}/work/mcp`)).body.result.structuredContent.stored, false)
})

test('answers bad requests with the errors of the specification', async t => {
  const url = `${(await start(t)).base}/work/mcp`
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const version = { 'mcp-protocol-version': MODERN, 'mcp-method': 'tools/list' }
  const cases: [string, Reply, number, number][] = [
    ['not JSON', await post(url, '{'), 400, -32700],
    ['a batch', await post(url, [request]), 400, -32600],
    ['a null id', await post(url, { ...request, id: null }), 400, -32600],
    ['no version', await post(url, request), 400, -32020],
    ['no _meta', await post(url, request, version), 400, -32602],
    ['another version in _meta', await modern(url, 'tools/list', {}, { 'mcp-protocol-version': '2025-11-25' }), 400, -32020],
    ['another method in the header', await modern(url, 'tools/list', {}, { 'mcp-method': 'tools/call' }), 400, -32020],
    ['no tool in the header', await modern(url, 'tools/call', { name: 'get_usage' }, { 'mcp-name': undefined }), 400, -32020],
    ['an unknown method', await modern(url, 'resources/list'), 404, -32601],
    ['an unknown method, older version', await legacy(url, 'resources/list'), 200, -32601],
    ['an unknown tool', await modern(url, 'tools/call', { name: 'set_usage' }), 200, -32602],
  ]
  for (const [what, { status, body }, expectedStatus, code] of cases) assert.deepEqual([status, body.error.code], [expectedStatus, code], what)

  const unsupported = await legacy(url, 'tools/list', {}, '2025-03-26')
  assert.equal(unsupported.status, 400)
  assert.equal(unsupported.body.error.code, -32022)
  assert.deepEqual(unsupported.body.error.data, { supported: [MODERN, '2025-11-25', '2025-06-18'], requested: '2025-03-26' })

  assert.equal((await modern(url, 'tools/call', { name: 'get_usage', arguments: { name: 'home' } })).body.result.isError, true)
  assert.equal((await post(url, request, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await post(url, 'x'.repeat(64 * 1024 + 1))).status, 413)
})

test('limits how often the tool can be called', async t => {
  const url = `${(await start(t)).base}/work/mcp`
  const results = []
  for (let i = 0; i < 61; i++) results.push((await call(url)).body.result)
  assert.equal(results[59].isError, undefined)
  assert.equal(results[60].isError, true)
  assert.match(results[60].content[0].text, /Too many calls/)
})
