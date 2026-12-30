// 1つのセッションだけに効く、閾値の緩和と解除。枠が戻ると元の閾値に戻る。

import type { Limits, Readings } from './decide.ts'

/** until は枠が戻る時刻。まだ値が届いていない枠では undefined。 */
type Relaxed = { percent: number; until?: number }

export type Override = {
  relaxed: Record<string, Relaxed>
  /** 解除した枠と、解除が終わる時刻。 */
  released: Record<string, number>
}

export const noOverride: Override = { relaxed: {}, released: {} }

export function relax(o: Override, limits: Limits, readings: Readings, percent: number, now: number): Override {
  const relaxed: Record<string, Relaxed> = {}
  for (const name of Object.keys(limits)) relaxed[name] = { percent, until: liveReset(readings, name, now) }
  return { ...o, relaxed }
}

export function release(o: Override, readings: Readings, names: string[], now: number): Override {
  const released = { ...o.released }
  for (const name of names) {
    const until = liveReset(readings, name, now)
    if (until !== undefined) released[name] = until
  }
  return { ...o, released }
}

/** 枠が戻って終わったものを外し、値が届いた枠には終わる時刻を付ける。 */
export function refresh(o: Override, readings: Readings, now: number): Override {
  const relaxed: Record<string, Relaxed> = {}
  for (const [name, r] of Object.entries(o.relaxed)) {
    const until = r.until ?? liveReset(readings, name, now)
    if (until === undefined || until > now) relaxed[name] = { percent: r.percent, until }
  }
  const released = Object.fromEntries(Object.entries(o.released).filter(([, until]) => until > now))
  return { relaxed, released }
}

/** 緩和と解除を当てはめた閾値。解除した枠には閾値がない。 */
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
