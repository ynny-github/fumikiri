// Relaxed and released thresholds for one session. They end when the window resets.
// The last command wins: relaxing a window ends its release, and releasing a window overrides its relaxed threshold.

import type { Limits, Readings } from './decide.ts'

/** `until` is when the window resets. Undefined while the window has no reading yet. */
type Relaxed = { percent: number; until?: number }

export type Override = {
  relaxed: Record<string, Relaxed>
  /** Released windows and when each release ends. */
  released: Record<string, number>
}

export const noOverride: Override = { relaxed: {}, released: {} }

/** Relaxes the named windows, or every window in `limits`. The other windows keep what they had. */
export function relax(o: Override, limits: Limits, readings: Readings, percent: number, now: number, names = Object.keys(limits)): Override {
  const relaxed = { ...o.relaxed }
  const released = { ...o.released }
  for (const name of names) {
    relaxed[name] = { percent, until: liveReset(readings, name, now) }
    delete released[name]
  }
  return { relaxed, released }
}

export function release(o: Override, readings: Readings, names: string[], now: number): Override {
  const released = { ...o.released }
  for (const name of names) {
    const until = liveReset(readings, name, now)
    if (until !== undefined) released[name] = until
  }
  return { ...o, released }
}

/** Drops entries whose window has reset, and sets the end time once a reading arrives. */
export function refresh(o: Override, readings: Readings, now: number): Override {
  const relaxed: Record<string, Relaxed> = {}
  for (const [name, r] of Object.entries(o.relaxed)) {
    const until = r.until ?? liveReset(readings, name, now)
    if (until === undefined || until > now) relaxed[name] = { percent: r.percent, until }
  }
  const released = Object.fromEntries(Object.entries(o.released).filter(([, until]) => until > now))
  return { relaxed, released }
}

/** Thresholds after relaxing and releasing. A released window has none. */
export function effectiveLimits(limits: Limits, o: Override): Limits {
  const result: Limits = {}
  for (const [name, limit] of Object.entries(limits)) {
    if (o.released[name] === undefined) result[name] = o.relaxed[name]?.percent ?? limit
  }
  return result
}

function liveReset(readings: Readings, name: string, now: number): number | undefined {
  const r = readings[name]
  return r !== undefined && r.resetsAt > now ? r.resetsAt : undefined
}
