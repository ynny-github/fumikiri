// Reference implementation of schema/remote.v1.md: stores usage documents as files, one per URL.
// Next to each document, /<name>/mcp lets MCP clients read it. That is an extra, not part of the contract.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { answerMessage } from './mcp.ts'

export type Options = {
  /** The folder that holds the documents. Created when the first one is stored. */
  dataDir: string
  /** The Bearer key that every request needs. Undefined lets every request in. */
  key?: string
}

/** The contract asks for at least this much. */
const MAX_BYTES = 64 * 1024

/** A document's name is also its file name. Lowercase only, because some file systems do not tell case apart. */
const PATH = /^\/([a-z0-9_-]{1,100})$/

/** The MCP endpoint of a document. A name has no slash, so this is never one. */
const MCP_PATH = /^\/([a-z0-9_-]{1,100})\/mcp$/

/** MCP asks servers to limit tool calls. This is for the whole server, and far more than a person's sessions need. */
const MCP_CALLS_PER_MINUTE = 60

export type UsageDocument = {
  schemaVersion: 1
  updatedAt: string
  windows: Record<string, { percentUsed: number; resetsAt: string; observedAt: string }>
}

const DATE_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isTime = (value: unknown): boolean => typeof value === 'string' && DATE_TIME.test(value) && !Number.isNaN(Date.parse(value))

/** Whether this is a document of schema/usage.v1.schema.json. Fields the schema does not name are fine. */
function isUsageDocument(value: unknown): value is UsageDocument {
  if (!isObject(value) || value['schemaVersion'] !== 1 || !isTime(value['updatedAt']) || !isObject(value['windows'])) return false
  return Object.values(value['windows']).every(
    w => isObject(w) && typeof w['percentUsed'] === 'number' && w['percentUsed'] >= 0 && isTime(w['resetsAt']) && isTime(w['observedAt']),
  )
}

const digest = (text: string): Buffer => createHash('sha256').update(text).digest()

function isAllowed(request: IncomingMessage, key: string | undefined): boolean {
  if (key === undefined) return true
  const given = /^Bearer +(.+)$/i.exec(request.headers.authorization ?? '')?.[1]
  // Digests have the same length, which timingSafeEqual needs.
  return given !== undefined && timingSafeEqual(digest(given), digest(key))
}

/** The whole body, or undefined if it is too large. */
async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    // Read on without keeping it: a client that is still sending would not see the answer.
    if (size <= MAX_BYTES) chunks.push(chunk)
    else chunks.length = 0
  }
  return size <= MAX_BYTES ? Buffer.concat(chunks) : undefined
}

function parse(body: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch {
    return undefined
  }
}

/** The stored bytes, or undefined if nothing is stored yet. */
async function load(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

/** Moves the document into place, so that a GET never sees half of it. */
async function store(dataDir: string, file: string, body: Buffer): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const part = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(part, body, { mode: 0o600 })
    await rename(part, file)
  } catch (error) {
    await rm(part, { force: true })
    throw error
  }
}

function send(response: ServerResponse, status: number, body: string | Buffer = '', headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'Cache-Control': 'no-store', ...headers }).end(body)
}

const sendError = (response: ServerResponse, status: number, error: string, headers: Record<string, string> = {}): void =>
  send(response, status, `${JSON.stringify({ error })}\n`, { 'Content-Type': 'application/json', ...headers })

/** Returns a function that says whether one more call fits into the current minute. */
function limiter(perMinute: number): () => boolean {
  let start = 0
  let calls = 0
  return () => {
    const now = performance.now()
    if (start === 0 || now - start >= 60_000) {
      start = now
      calls = 0
    }
    return ++calls <= perMinute
  }
}

async function answerMcp(request: IncomingMessage, response: ServerResponse, name: string, dataDir: string, allowCall: () => boolean): Promise<void> {
  // There is no stream to GET and no session to DELETE.
  if (request.method !== 'POST') return sendError(response, 405, 'Use POST', { Allow: 'POST' })
  if (!/^application\/json *(;|$)/i.test(request.headers['content-type'] ?? '')) return sendError(response, 415, 'Use Content-Type: application/json')
  const body = await readBody(request)
  if (body === undefined) return sendError(response, 413, 'The body is larger than 64 KiB')

  const read = async (): Promise<UsageDocument | undefined> => {
    const file = join(dataDir, `${name}.json`)
    const stored = await load(file)
    if (stored === undefined) return undefined
    const document = parse(stored)
    if (!isUsageDocument(document)) throw new Error(`${file} does not match usage.v1.schema.json`)
    return document
  }
  const answer = await answerMessage(parse(body), request.headers, { name, read, allowCall })
  if (answer.body === undefined) return send(response, answer.status)
  return send(response, answer.status, JSON.stringify(answer.body), { 'Content-Type': 'application/json' })
}

async function answer(request: IncomingMessage, response: ServerResponse, { dataDir, key }: Options, allowCall: () => boolean): Promise<void> {
  const path = (request.url ?? '').split('?')[0]!
  const mcpName = MCP_PATH.exec(path)?.[1]
  // Browsers add Origin to every POST, and no web page has business here. This also stops DNS rebinding.
  if (mcpName !== undefined && request.headers.origin !== undefined) return sendError(response, 403, 'Requests from web pages are not allowed')

  if (!isAllowed(request, key)) return sendError(response, 401, 'The key is missing or wrong', { 'WWW-Authenticate': 'Bearer' })
  if (mcpName !== undefined) return answerMcp(request, response, mcpName, dataDir, allowCall)

  const name = PATH.exec(path)?.[1]
  if (name === undefined) return sendError(response, 404, 'Use a path of one name in lowercase, such as /claude-code')
  const file = join(dataDir, `${name}.json`)

  if (request.method === 'GET') {
    const body = await load(file)
    if (body === undefined) return sendError(response, 404, 'Nothing is stored yet')
    return send(response, 200, body, { 'Content-Type': 'application/json' })
  }

  if (request.method === 'PUT') {
    const body = await readBody(request)
    if (body === undefined) return sendError(response, 413, 'The body is larger than 64 KiB')
    if (!isUsageDocument(parse(body))) return sendError(response, 400, 'The body does not match usage.v1.schema.json')
    // Stored as it came, so that fields this server does not know come back too.
    await store(dataDir, file, body)
    return send(response, 204)
  }

  return sendError(response, 405, 'Use GET or PUT', { Allow: 'GET, PUT' })
}

/** The server, not listening yet. */
export function createUsageServer(options: Options): Server {
  const allowCall = limiter(MCP_CALLS_PER_MINUTE)
  return createServer((request, response) => {
    answer(request, response, options, allowCall).catch((error: unknown) => {
      // A client that left in the middle of its request is not worth a line.
      if (request.destroyed && !request.complete) return
      console.error(error)
      if (response.headersSent) response.destroy()
      else sendError(response, 500, 'Could not read or write the document')
    })
  })
}
