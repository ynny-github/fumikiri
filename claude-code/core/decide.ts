// Decides whether to pass or wait. Independent of any tool. All times are in milliseconds since the epoch.

/** Usage of one quota window. `at` is when the reading arrived. */
export type Reading = { percentUsed: number; resetsAt: number; at: number }

/** Readings by window name. */
export type Readings = Record<string, Reading>

/** Thresholds (%) by window name. */
export type Limits = Record<string, number>

export type Input = {
  readings: Readings
  limits: Limits
  now: number
  /** When a response first came without usage data. Undefined while data is arriving. */
  missingSince?: number
  /** How long to wait before letting one request through when there is no usage data. */
  recheckMs: number
}

export type Decision = { kind: 'pass'; reason: 'under' | 'recheck' } | Waiting

/** A decision to wait, and until when: for the reset of the windows that are over, or for the next check without usage data. */
export type Waiting = { kind: 'wait'; reason: 'over'; until: number; over: string[] } | { kind: 'wait'; reason: 'missing'; until: number }

export function decide({ readings, limits, now, missingSince, recheckMs }: Input): Decision {
  const live = Object.entries(readings).filter(([, r]) => r.resetsAt > now)

  // Wait for whichever window resets last.
  const over = live.filter(([name, r]) => r.percentUsed >= (limits[name] ?? Infinity))
  if (over.length > 0) {
    return {
      kind: 'wait',
      reason: 'over',
      until: Math.max(...over.map(([, r]) => r.resetsAt)),
      over: over.map(([name]) => name),
    }
  }

  // Trust a reading that reached another session after the response without data.
  if (missingSince !== undefined && !live.some(([, r]) => r.at > missingSince)) {
    const until = missingSince + recheckMs
    return now < until ? { kind: 'wait', reason: 'missing', until } : { kind: 'pass', reason: 'recheck' }
  }

  return { kind: 'pass', reason: 'under' }
}

/** Keeps the later reading for each window. On a tie, the one from `b`, which is the one that just arrived. */
export function newest(a: Readings, b: Readings): Readings {
  const merged: Readings = { ...a }
  for (const [name, r] of Object.entries(b)) {
    const other = merged[name]
    if (other === undefined || r.at >= other.at) merged[name] = r
  }
  return merged
}
