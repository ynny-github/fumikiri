import { describe, expect, test } from 'claude-code/testing'
import { decide, newest, type Readings } from '../core/decide.ts'
import { effectiveLimits, noOverride, refresh, relax, release } from '../core/override.ts'

const limits = { five_hour: 80, seven_day: 90 }
const recheckMs = 600_000
const reading = (percentUsed: number, resetsAt: number, at = 0) => ({ percentUsed, resetsAt, at })
const at = (now: number, readings: Readings, missingSince?: number) => decide({ readings, limits, now, missingSince, recheckMs })

describe('decide', () => {
  test('使用率がまだ何もなければ通す', () => {
    expect(at(0, {})).toEqual({ kind: 'pass', reason: 'under' })
  })
  test('閾値より下なら通し、閾値ちょうどで待たせる', () => {
    expect(at(0, { five_hour: reading(79.9, 100) }).kind).toBe('pass')
    expect(at(0, { five_hour: reading(80, 100) })).toEqual({ kind: 'wait', reason: 'over', until: 100, over: ['five_hour'] })
  })
  test('週の枠には週の閾値を使う', () => {
    expect(at(0, { seven_day: reading(89, 500) }).kind).toBe('pass')
    expect(at(0, { seven_day: reading(90, 500) })).toEqual({ kind: 'wait', reason: 'over', until: 500, over: ['seven_day'] })
  })
  test('両方超えていたら、遅いほうの時刻まで待つ', () => {
    const both = { five_hour: reading(95, 100), seven_day: reading(95, 500) }
    expect(at(0, both)).toEqual({ kind: 'wait', reason: 'over', until: 500, over: ['five_hour', 'seven_day'] })
  })
  test('戻る時刻を過ぎた値は使わない', () => {
    expect(at(100, { five_hour: reading(95, 100) }).kind).toBe('pass')
  })
  test('使用率が届かなければ待たせ、間隔が過ぎたら1回通す', () => {
    expect(at(1000, {}, 1000)).toEqual({ kind: 'wait', reason: 'missing', until: 601_000 })
    expect(at(601_000, {}, 1000)).toEqual({ kind: 'pass', reason: 'recheck' })
  })
  test('後からほかのセッションに値が届いていれば、待たせない', () => {
    expect(at(3000, { five_hour: reading(10, 9000, 2000) }, 1000)).toEqual({ kind: 'pass', reason: 'under' })
    expect(at(3000, { five_hour: reading(10, 9000, 500) }, 1000).kind).toBe('wait')
  })
})

test('newest は枠ごとに後から届いた値を残す', () => {
  const a = { five_hour: reading(50, 100, 10), seven_day: reading(20, 500, 30) }
  const b = { five_hour: reading(60, 100, 20), seven_day: reading(10, 500, 20) }
  expect(newest(a, b)).toEqual({ five_hour: b.five_hour, seven_day: a.seven_day })
})

describe('緩和と解除', () => {
  const readings = { five_hour: reading(92, 100), seven_day: reading(40, 500) }
  test('緩和は、それぞれの枠が戻るまで効く', () => {
    const o = relax(noOverride, limits, readings, 95, 0)
    expect(effectiveLimits(limits, o)).toEqual({ five_hour: 95, seven_day: 95 })
    expect(effectiveLimits(limits, refresh(o, readings, 100))).toEqual({ five_hour: 80, seven_day: 95 })
    expect(effectiveLimits(limits, refresh(o, readings, 500))).toEqual(limits)
  })
  test('値が届く前に緩和しても、届いた枠が戻れば元に戻る', () => {
    const o = refresh(relax(noOverride, limits, {}, 95, 0), readings, 10)
    expect(effectiveLimits(limits, refresh(o, {}, 100))).toEqual({ five_hour: 80, seven_day: 95 })
  })
  test('解除した枠だけ、戻るまで閾値がなくなる', () => {
    const o = release(noOverride, readings, ['five_hour'], 0)
    expect(effectiveLimits(limits, o)).toEqual({ seven_day: 90 })
    expect(effectiveLimits(limits, refresh(o, readings, 100))).toEqual(limits)
  })
})
