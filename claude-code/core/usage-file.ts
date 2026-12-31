// The usage file that other programs of the same user may read. Its format is a public contract, described by
// schema/usage.v1.schema.json at the root of the repository. quota-gate only writes it, so changing it never
// affects whether a request is held.

import type { Readings } from './decide.ts'

/** Raise this, and add a schema, when a field is removed, renamed, or changes meaning or unit. Not when one is added. */
export const SCHEMA_VERSION = 1

/** An unchanged reading is written again only after this long, to spare the disk. */
const REWRITE_MS = 60_000

export type UsageFile = {
  schemaVersion: typeof SCHEMA_VERSION
  updatedAt: string
  windows: Record<string, { percentUsed: number; resetsAt: string; observedAt: string }>
}

/** What was written last, and when. */
export type Written = { values: string; at: number }

const iso = (ms: number): string => new Date(ms).toISOString()

/** The content to write. Windows past their reset are left out. */
export function usageFile(readings: Readings, now: number): UsageFile {
  const windows: UsageFile['windows'] = {}
  for (const [name, r] of Object.entries(readings)) {
    if (r.resetsAt > now) windows[name] = { percentUsed: r.percentUsed, resetsAt: iso(r.resetsAt), observedAt: iso(r.at) }
  }
  return { schemaVersion: SCHEMA_VERSION, updatedAt: iso(now), windows }
}

/** Returns what to remember if the file should be written now, or undefined if it can be left as it is. */
export function dueWrite(file: UsageFile, last: Written | undefined, now: number): Written | undefined {
  const values = JSON.stringify(Object.entries(file.windows).map(([name, w]) => [name, w.percentUsed, w.resetsAt]).sort())
  if (last !== undefined && last.values === values && now - last.at < REWRITE_MS) return undefined
  return { values, at: now }
}
