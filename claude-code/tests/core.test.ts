import { describe, expect, test } from 'claude-code/testing'
import { decide, newest, type Readings } from '../core/decide.ts'
import { effectiveLimits, noOverride, refresh, relax, release } from '../core/override.ts'

const limits = { five_hour: 80, seven_day: 90 }
const recheckMs = 600_000
const reading = (percentUsed: number, resetsAt: number, at = 0) => ({ percentUsed, resetsAt, at })
const at = (now: number, readings: Readings, missingSince?: number) => decide({ readings, limits, now, missingSince, recheckMs })

describe('decide', () => {
  test('passes with no readings yet', () => {
    expect(at(0, {})).toEqual({ kind: 'pass', reason: 'under' })
  })
  test('passes below the threshold and waits at it', () => {
    expect(at(0, { five_hour: reading(79.9, 100) }).kind).toBe('pass')
    expect(at(0, { five_hour: reading(80, 100) })).toEqual({ kind: 'wait', reason: 'over', until: 100, over: ['five_hour'] })
  })
  test('uses the weekly threshold for the weekly window', () => {
    expect(at(0, { seven_day: reading(89, 500) }).kind).toBe('pass')
    expect(at(0, { seven_day: reading(90, 500) })).toEqual({ kind: 'wait', reason: 'over', until: 500, over: ['seven_day'] })
  })
  test('waits for the later reset when both are over', () => {
    const both = { five_hour: reading(95, 100), seven_day: reading(95, 500) }
    expect(at(0, both)).toEqual({ kind: 'wait', reason: 'over', until: 500, over: ['five_hour', 'seven_day'] })
  })
  test('ignores readings past their reset', () => {
    expect(at(100, { five_hour: reading(95, 100) }).kind).toBe('pass')
  })
  test('waits without data and passes once after the interval', () => {
    expect(at(1000, {}, 1000)).toEqual({ kind: 'wait', reason: 'missing', until: 601_000 })
    expect(at(601_000, {}, 1000)).toEqual({ kind: 'pass', reason: 'recheck' })
  })
  test('does not wait if a later reading reached another session', () => {
    expect(at(3000, { five_hour: reading(10, 9000, 2000) }, 1000)).toEqual({ kind: 'pass', reason: 'under' })
    expect(at(3000, { five_hour: reading(10, 9000, 500) }, 1000).kind).toBe('wait')
  })
})

test('newest keeps the later reading for each window, and the second of two at the same time', () => {
  const a = { five_hour: reading(50, 100, 10), seven_day: reading(20, 500, 30) }
  const b = { five_hour: reading(60, 100, 20), seven_day: reading(10, 500, 20) }
  expect(newest(a, b)).toEqual({ five_hour: b.five_hour, seven_day: a.seven_day })
  expect(newest({ five_hour: reading(50, 100, 10) }, { five_hour: reading(100, 100, 10) })).toEqual({ five_hour: reading(100, 100, 10) })
})

describe('relax and release', () => {
  const readings = { five_hour: reading(92, 100), seven_day: reading(40, 500) }
  test('relaxing lasts until each window resets', () => {
    const o = relax(noOverride, limits, readings, 95, 0)
    expect(effectiveLimits(limits, o)).toEqual({ five_hour: 95, seven_day: 95 })
    expect(effectiveLimits(limits, refresh(o, readings, 100))).toEqual({ five_hour: 80, seven_day: 95 })
    expect(effectiveLimits(limits, refresh(o, readings, 500))).toEqual(limits)
  })
  test('relaxing before a reading arrives still ends at the reset', () => {
    const o = refresh(relax(noOverride, limits, {}, 95, 0), readings, 10)
    expect(effectiveLimits(limits, refresh(o, {}, 100))).toEqual({ five_hour: 80, seven_day: 95 })
  })
  test('the last of relax and release wins', () => {
    const released = release(noOverride, readings, ['five_hour'], 0)
    expect(effectiveLimits(limits, relax(released, limits, readings, 95, 0))).toEqual({ five_hour: 95, seven_day: 95 })
    const relaxed = relax(noOverride, limits, readings, 95, 0)
    expect(effectiveLimits(limits, release(relaxed, readings, ['five_hour'], 0))).toEqual({ seven_day: 95 })
  })
  test('relaxing one window leaves the other as it was', () => {
    const o = relax(release(noOverride, readings, ['five_hour'], 0), limits, readings, 95, 0, ['seven_day'])
    expect(effectiveLimits(limits, o)).toEqual({ seven_day: 95 })
    expect(effectiveLimits(limits, relax(o, limits, readings, 85, 0, ['five_hour']))).toEqual({ five_hour: 85, seven_day: 95 })
  })
  test('only a released window loses its threshold until the reset', () => {
    const o = release(noOverride, readings, ['five_hour'], 0)
    expect(effectiveLimits(limits, o)).toEqual({ seven_day: 90 })
    expect(effectiveLimits(limits, refresh(o, readings, 100))).toEqual(limits)
  })
})
