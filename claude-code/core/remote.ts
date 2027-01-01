// The document that machines share through a server. The rules are in schema/remote.v1.md at the root of the
// repository, and the format is that of the usage file. Only the rules are here: remote.ts does the requests.

import type { Reading, Readings } from './decide.ts'
import { SCHEMA_VERSION } from './usage-file.ts'

type Fields = Record<string, unknown>

/** What a server returned. `foreign` has a version this client does not know, and must not be overwritten. */
export type Stored = { kind: 'document'; fields: Fields; windows: Fields } | { kind: 'broken' } | { kind: 'foreign' }

const HOUR = 3_600_000

/**
 * How far away the reset of each window can be, with an hour to spare for clocks that differ. Without this,
 * one broken value could hold requests for years. Only these windows are read.
 */
const LONGEST: Record<string, number> = { five_hour: 6 * HOUR, seven_day: 169 * HOUR }

const DATE_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Milliseconds since the epoch. NaN if it is not a date and time. */
const time = (value: unknown): number => (typeof value === 'string' && DATE_TIME.test(value) ? Date.parse(value) : NaN)

export function parseStored(text: string): Stored {
  let fields: unknown
  try {
    fields = JSON.parse(text)
  } catch {
    return { kind: 'broken' }
  }
  if (!isObject(fields) || fields['schemaVersion'] === undefined) return { kind: 'broken' }
  if (fields['schemaVersion'] !== SCHEMA_VERSION) return { kind: 'foreign' }
  const windows = fields['windows']
  return isObject(windows) ? { kind: 'document', fields, windows } : { kind: 'broken' }
}

/** A window as a reading, or undefined if it does not match the schema. */
function toReading(window: unknown): Reading | undefined {
  if (!isObject(window)) return undefined
  const percentUsed = window['percentUsed']
  const resetsAt = time(window['resetsAt'])
  const at = time(window['observedAt'])
  if (typeof percentUsed !== 'number' || !(percentUsed >= 0) || Number.isNaN(resetsAt) || Number.isNaN(at)) return undefined
  return { percentUsed, resetsAt, at }
}

/** The readings in a stored document that can be used now. */
export function storedReadings(stored: Stored, now: number): Readings {
  const usable: Readings = {}
  if (stored.kind !== 'document') return usable
  for (const [name, longest] of Object.entries(LONGEST)) {
    const r = toReading(stored.windows[name])
    if (r !== undefined && r.at <= now && r.resetsAt > now && r.resetsAt - now <= longest) usable[name] = r
  }
  return usable
}

/** Of two readings at the same time, one's own counts as later, unless they say the same. */
const isLater = (own: Reading, theirs: Reading): boolean =>
  own.at > theirs.at || (own.at === theirs.at && (own.percentUsed !== theirs.percentUsed || own.resetsAt !== theirs.resetsAt))

/**
 * The document to store in place of `stored`, or undefined if `own` holds nothing newer. Fields this client
 * does not know stay, and so do windows it does not know until they reset.
 */
export function mergeStored(stored: Stored | undefined, own: Readings, now: number): Fields | undefined {
  const before = stored ?? { kind: 'broken' }
  if (before.kind === 'foreign') return undefined
  const old = before.kind === 'document' ? before : { fields: {}, windows: {} }
  const usable = storedReadings(before, now)
  const windows: Fields = {}
  for (const [name, window] of Object.entries(old.windows)) {
    const r = toReading(window)
    if (usable[name] !== undefined || (LONGEST[name] === undefined && r !== undefined && r.resetsAt > now)) windows[name] = window
  }
  let isNewer = false
  for (const [name, r] of Object.entries(own)) {
    const theirs = usable[name]
    if (r.resetsAt <= now || (theirs !== undefined && !isLater(r, theirs))) continue
    const window = windows[name]
    windows[name] = {
      ...(isObject(window) ? window : {}),
      percentUsed: r.percentUsed,
      resetsAt: new Date(r.resetsAt).toISOString(),
      observedAt: new Date(r.at).toISOString(),
    }
    isNewer = true
  }
  if (!isNewer) return undefined
  return { ...old.fields, schemaVersion: SCHEMA_VERSION, updatedAt: new Date(now).toISOString(), windows }
}
