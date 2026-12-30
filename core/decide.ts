// 通すか待つかの判定。特定のツールには依存しない。時刻はすべてエポックからのミリ秒。

/** 1つの枠の使用率。at はその値が届いた時刻。 */
export type Reading = { percentUsed: number; resetsAt: number; at: number }

/** 枠の名前ごとの使用率。 */
export type Readings = Record<string, Reading>

/** 枠の名前ごとの閾値（%）。 */
export type Limits = Record<string, number>

export type Input = {
  readings: Readings
  limits: Limits
  now: number
  /** 返答が来たのに使用率が付いていなかった時刻。使用率が届いていれば undefined。 */
  missingSince?: number
  /** 使用率が届かないとき、1回通すまでの間隔。 */
  recheckMs: number
}

export type Decision =
  | { kind: 'pass'; reason: 'under' | 'recheck' }
  | { kind: 'wait'; reason: 'over'; until: number; over: string[] }
  | { kind: 'wait'; reason: 'missing'; until: number }

export function decide({ readings, limits, now, missingSince, recheckMs }: Input): Decision {
  const live = Object.entries(readings).filter(([, r]) => r.resetsAt > now)

  // 戻る時刻が遅いほうまで待つ。
  const over = live.filter(([name, r]) => r.percentUsed >= (limits[name] ?? Infinity))
  if (over.length > 0) {
    return {
      kind: 'wait',
      reason: 'over',
      until: Math.max(...over.map(([, r]) => r.resetsAt)),
      over: over.map(([name]) => name),
    }
  }

  // 値のない返答より後に、ほかのセッションへ値が届いていれば、それを信じる。
  if (missingSince !== undefined && !live.some(([, r]) => r.at > missingSince)) {
    const until = missingSince + recheckMs
    return now < until ? { kind: 'wait', reason: 'missing', until } : { kind: 'pass', reason: 'recheck' }
  }

  return { kind: 'pass', reason: 'under' }
}

/** 枠ごとに、後から届いた値を残す。 */
export function newest(a: Readings, b: Readings): Readings {
  const merged: Readings = { ...a }
  for (const [name, r] of Object.entries(b)) {
    const other = merged[name]
    if (other === undefined || r.at > other.at) merged[name] = r
  }
  return merged
}
