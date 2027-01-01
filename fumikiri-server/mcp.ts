// A read-only view of the stored usage for MCP clients: one tool, get_usage, over stateless Streamable HTTP.
// It is not part of schema/remote.v1.md. server.ts handles HTTP, the Origin and the key. This file answers messages.
//
// Since 2026-07-28 every request says which version it speaks. Older clients start with initialize instead.
// Both are served without remembering anything between requests.
// https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http

import type { IncomingHttpHeaders } from 'node:http'
import { isObject, type UsageDocument } from './server.ts'

const MODERN = '2026-07-28'
/** Versions that start with initialize, newest first. Older ones also need batches, which this does not read. */
const LEGACY = ['2025-11-25', '2025-06-18']
const SUPPORTED = [MODERN, ...LEGACY]

const META = 'io.modelcontextprotocol'
const SERVER_INFO = { name: 'fumikiri-server', version: '1.0.0' }
const CAPABILITIES = { tools: {} }
/** The tool list changes only with the code. */
const CACHE = { ttlMs: 3_600_000, cacheScope: 'private' }

const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602
const HEADER_MISMATCH = -32020
const UNSUPPORTED_VERSION = -32022

const time = { type: 'string', format: 'date-time' }

const GET_USAGE = {
  name: 'get_usage',
  title: 'Get usage',
  description:
    'Returns how much of the subscription quota is used, as last stored by fumikiri, for each quota window (Claude Code has five_hour and seven_day). ' +
    'This is a stored reading, not a live one: observedAt says when it was measured. If hasReset is true, the window has reset since then and percentUsed is out of date.',
  inputSchema: { type: 'object', additionalProperties: false },
  outputSchema: {
    type: 'object',
    required: ['name', 'stored', 'checkedAt', 'windows'],
    properties: {
      name: { type: 'string', description: 'The name this usage is stored under, from the URL.' },
      stored: { type: 'boolean', description: 'False if no usage has been stored for this name yet.' },
      checkedAt: { ...time, description: 'The time of this answer, by the clock of the server.' },
      windows: {
        type: 'object',
        description: 'One entry per quota window that has usage data.',
        additionalProperties: {
          type: 'object',
          required: ['percentUsed', 'resetsAt', 'observedAt', 'hasReset'],
          properties: {
            percentUsed: { type: 'number', minimum: 0, description: 'How much of the window was used at observedAt, in percent.' },
            resetsAt: { ...time, description: 'When the window resets.' },
            observedAt: { ...time, description: 'When this usage was measured.' },
            hasReset: { type: 'boolean', description: 'True if resetsAt has passed, so percentUsed is out of date.' },
          },
        },
      },
      note: { type: 'string', description: 'What to know before using these values, if anything.' },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}

export type Source = {
  /** The name in the URL. */
  name: string
  /** The stored document, or undefined if there is none. Rejects if it cannot be read or is broken. */
  read: () => Promise<UsageDocument | undefined>
  /** Whether one more tool call is within the rate limit. */
  allowCall: () => boolean
}

/** What to send: a status, and a JSON body unless there is nothing to say. */
export type Answer = { status: number; body?: object }

function usageResult(name: string, document: UsageDocument | undefined, now: number): object {
  const checkedAt = new Date(now).toISOString()
  if (document === undefined) return { name, stored: false, checkedAt, windows: {}, note: 'No usage is stored for this name yet.' }

  // Only the known fields. A document may hold others, which are not for this answer.
  const windows = Object.entries(document.windows).map(
    ([window, { percentUsed, resetsAt, observedAt }]) => [window, { percentUsed, resetsAt, observedAt, hasReset: Date.parse(resetsAt) <= now }] as const,
  )
  const old = windows.filter(([, w]) => w.hasReset).map(([window]) => window)
  const note = old.length === 0 ? {} : { note: `Reset since it was measured, so percentUsed is out of date: ${old.join(', ')}.` }
  return { name, stored: true, checkedAt, windows: Object.fromEntries(windows), ...note }
}

const toolError = (text: string): object => ({ content: [{ type: 'text', text }], isError: true })

async function getUsage(args: Record<string, unknown>, { name, read, allowCall }: Source): Promise<object> {
  if (Object.keys(args).length > 0) return toolError('get_usage takes no arguments. The URL of this server decides whose usage it returns.')
  if (!allowCall()) return toolError('Too many calls. Try again in a minute.')
  try {
    const result = usageResult(name, await read(), Date.now())
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
  } catch (error) {
    console.error(error)
    return toolError('The stored usage could not be read.')
  }
}

/** A header value that the client may have wrapped in Base64. */
function decoded(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const base64 = /^=\?base64\?(.*)\?=$/.exec(value)?.[1]
  return base64 === undefined ? value : Buffer.from(base64, 'base64').toString()
}

/** Answers the body of one POST. Undefined stands for a body that is not JSON. */
export async function answerMessage(message: unknown, headers: IncomingHttpHeaders, source: Source): Promise<Answer> {
  const given = isObject(message) ? message['id'] : undefined
  const id = typeof given === 'string' || typeof given === 'number' ? given : undefined
  const fail = (status: number, code: number, text: string, data?: object): Answer => ({
    status,
    body: { jsonrpc: '2.0', ...(id !== undefined && { id }), error: { code, message: text, ...(data && { data }) } },
  })

  if (message === undefined) return fail(400, PARSE_ERROR, 'The body is not JSON')
  if (!isObject(message) || message['jsonrpc'] !== '2.0' || typeof message['method'] !== 'string') {
    return fail(400, INVALID_REQUEST, 'The body is not a single JSON-RPC request or notification')
  }
  // No notification changes anything here.
  if (!('id' in message)) return { status: 202 }
  if (id === undefined) return fail(400, INVALID_REQUEST, 'The id must be a string or a number')

  const method = message['method']
  const params = message['params'] ?? {}
  if (!isObject(params)) return fail(400, INVALID_PARAMS, 'params must be an object')
  const meta = isObject(params['_meta']) ? params['_meta'] : {}
  const metaVersion = meta[`${META}/protocolVersion`]
  const version = headers['mcp-protocol-version']

  if (method === 'initialize' && metaVersion === undefined) {
    const requested = params['protocolVersion']
    const protocolVersion = LEGACY.find(v => v === requested) ?? LEGACY[0]
    return { status: 200, body: { jsonrpc: '2.0', id, result: { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO } } }
  }

  if (typeof version !== 'string') return fail(400, HEADER_MISMATCH, 'The MCP-Protocol-Version header is missing')
  if (metaVersion !== undefined && metaVersion !== version) {
    return fail(400, HEADER_MISMATCH, 'The MCP-Protocol-Version header does not match the version in _meta')
  }
  if (!SUPPORTED.includes(version)) {
    return fail(400, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: SUPPORTED, requested: version })
  }

  const modern = version === MODERN
  if (modern) {
    if (metaVersion === undefined || !isObject(meta[`${META}/clientCapabilities`])) {
      return fail(400, INVALID_PARAMS, `_meta needs ${META}/protocolVersion and ${META}/clientCapabilities`)
    }
    if (headers['mcp-method'] !== method) return fail(400, HEADER_MISMATCH, 'The Mcp-Method header does not match the method')
    if (method === 'tools/call' && decoded(headers['mcp-name']) !== params['name']) {
      return fail(400, HEADER_MISMATCH, 'The Mcp-Name header does not match the name of the tool')
    }
  }
  const succeed = (result: object): Answer => ({
    status: 200,
    body: { jsonrpc: '2.0', id, result: modern ? { resultType: 'complete', ...result, _meta: { [`${META}/serverInfo`]: SERVER_INFO } } : result },
  })

  if (method === 'server/discover' && modern) return succeed({ supportedVersions: SUPPORTED, capabilities: CAPABILITIES, ...CACHE })
  if (method === 'ping' && !modern) return succeed({})
  if (method === 'tools/list') return succeed({ tools: [GET_USAGE], ...(modern && CACHE) })
  if (method === 'tools/call') {
    if (params['name'] !== GET_USAGE.name) return fail(200, INVALID_PARAMS, 'Unknown tool. The only one is get_usage')
    const args = params['arguments'] ?? {}
    if (!isObject(args)) return fail(200, INVALID_PARAMS, 'arguments must be an object')
    return succeed(await getUsage(args, source))
  }
  return fail(modern ? 404 : 200, METHOD_NOT_FOUND, 'Method not found')
}
