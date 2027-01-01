// Shares readings with other machines through a server, as described in schema/remote.v1.md at the root of the
// repository. Off unless a URL is set. Nothing here throws: without the server, the session goes on by itself.

import type { HttpInit, HttpResponse } from 'claude-code'
import type { Readings } from './core/decide.ts'
import { mergeStored, parseStored, storedReadings, type Stored } from './core/remote.ts'
import { dueWrite, usageFile, type Written } from './core/usage-file.ts'

/** A server that does not answer holds the first request for this long, once. */
const TIMEOUT_MS = 3000

/** The shortest time between two reads, and how long a failure keeps this session from trying again. */
const INTERVAL_MS = 60_000

/** What this file needs from Claude Code. */
export type RemoteIo = {
  now: () => Promise<number>
  /** The URL and the key from the environment. */
  url: () => Promise<string | undefined>
  key: () => Promise<string | undefined>
  fetch: (url: string, init: HttpInit) => Promise<HttpResponse>
}

type Target = { url: string; key?: string }

/** How the last exchange with the server went. `problem` is undefined if it went well. */
export type RemoteState = { at: number; problem?: string }

/** A failure described for the person, without the URL or the key. */
class RemoteError extends Error {}

const text = (value: unknown): string | undefined => String(value ?? '').trim() || undefined

/**
 * The server to use. The environment comes before the settings, but a URL from the environment never gets the
 * key from the settings, which was saved for another server.
 */
async function findTarget(io: RemoteIo, settings: { url: unknown; key: unknown }): Promise<Target | undefined> {
  const url = text(await io.url().catch(() => undefined))
  const key = text(await io.key().catch(() => undefined))
  if (url !== undefined) return { url, key }
  const saved = text(settings.url)
  return saved === undefined ? undefined : { url: saved, key: key ?? text(settings.key) }
}

async function send(io: RemoteIo, { url, key }: Target, init: HttpInit): Promise<{ status: number; text: string }> {
  if (!/^https?:\/\/\S+$/i.test(url)) throw new RemoteError('the URL must start with https:// or http://')
  const headers = { ...init.headers, ...(key === undefined ? {} : { Authorization: `Bearer ${key}` }) }
  let response
  try {
    // A redirect could take the key to another host.
    response = await io.fetch(url, { ...init, headers, redirect: 'manual', timeoutMs: TIMEOUT_MS })
  } catch {
    throw new RemoteError('the server could not be reached')
  }
  if (response.status === 401 || response.status === 403) throw new RemoteError(`the server refused the key (${response.status})`)
  return response
}

/** What the server holds. Undefined if it holds nothing yet. */
async function load(io: RemoteIo, target: Target): Promise<Stored | undefined> {
  const { status, text } = await send(io, target, { headers: { Accept: 'application/json' } })
  if (status === 404) return undefined
  if (status !== 200) throw new RemoteError(`the server answered ${status}`)
  const stored = parseStored(text)
  if (stored.kind === 'foreign') throw new RemoteError('the server holds a format this version does not know')
  return stored
}

export type Remote = ReturnType<typeof createRemote>

export function createRemote(settings: { url: unknown; key: unknown }) {
  let target: Promise<Target | undefined> | undefined
  let state: RemoteState | undefined
  let readAt: number | undefined
  let reading: Promise<Readings> | undefined
  let sent: Written | undefined
  let latest: Readings = {}
  let writing: Promise<void> | undefined
  let again = false

  const getTarget = (io: RemoteIo): Promise<Target | undefined> => (target ??= findTarget(io, settings))

  /** Runs an exchange with the server and remembers how it went. */
  async function exchange<T>(io: RemoteIo, run: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await run()
      state = { at: await io.now() }
      return result
    } catch (error) {
      state = { at: await io.now(), problem: error instanceof RemoteError ? error.message : 'something went wrong' }
      return undefined
    }
  }

  async function writeOnce(io: RemoteIo): Promise<void> {
    const to = await getTarget(io)
    if (to === undefined) return
    const now = await io.now()
    if (state?.problem !== undefined && now - state.at < INTERVAL_MS) return
    const own = latest
    const due = dueWrite(usageFile(own, now), sent, now)
    if (due === undefined) return
    await exchange(io, async () => {
      // Without having read the document, writing could replace something newer.
      const merged = mergeStored(await load(io, to), own, await io.now())
      if (merged !== undefined) {
        const { status } = await send(io, to, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(merged) })
        if (status < 200 || status > 299) throw new RemoteError(`the server answered ${status}`)
      }
      sent = due
    })
  }

  return {
    /** Whether it is time to read: at first, and then at most once a minute. A read that is under way counts. */
    async isDue(io: RemoteIo): Promise<boolean> {
      if ((await getTarget(io)) === undefined) return false
      return reading !== undefined || readAt === undefined || (await io.now()) - readAt >= INTERVAL_MS
    },

    hasRead: (): boolean => readAt !== undefined && reading === undefined,

    /** The usable readings of other machines. Requests that ask at the same time share one read. */
    read(io: RemoteIo): Promise<Readings> {
      reading ??= (async () => {
        const to = await getTarget(io)
        readAt = await io.now()
        if (to === undefined) return {}
        const stored = await exchange(io, () => load(io, to))
        return stored === undefined ? {} : storedReadings(stored, await io.now())
      })().finally(() => {
        reading = undefined
      })
      return reading
    },

    /** Sends readings if they are due. One write runs at a time, and the last readings win. */
    write(io: RemoteIo, readings: Readings): Promise<void> {
      latest = readings
      again = true
      writing ??= (async () => {
        while (again) {
          again = false
          await writeOnce(io)
        }
      })().finally(() => {
        writing = undefined
      })
      return writing
    },

    state: (): RemoteState | undefined => state,
  }
}
