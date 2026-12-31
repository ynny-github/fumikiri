// Text shown on screen.

import type { Decision, Limits, Readings } from '../core/decide.ts'

const NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const WAIT = 'Wait until it resets'
export const STOP = 'Stop and return to the prompt'
export const STOPPED = 'quota-gate stopped here without sending the request. To pick up where you left off, type "continue".'

export const nameOf = (kind: string): string => NAMES[kind] ?? kind

/** The window a person named in a command: its name as shown on screen, or `5h` for the 5-hour one. */
export function kindOf(word: string): string | undefined {
  if (word === '5h') return 'five_hour'
  return Object.keys(NAMES).find(kind => NAMES[kind] === word)
}

export function timeText(ms: number): string {
  const d = new Date(ms)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${two(d.getHours())}:${two(d.getMinutes())}`
}

export function usageText(readings: Readings, limits: Limits, now: number): string {
  const live = Object.entries(readings).filter(([, r]) => r.resetsAt > now)
  if (live.length === 0) return 'No usage data yet'
  return live
    .map(([kind, r]) => {
      const limit = limits[kind]
      return `${nameOf(kind)} ${Math.round(r.percentUsed)}% (${limit === undefined ? 'released' : `threshold ${limit}%`})`
    })
    .join(', ')
}

const overText = (over: string[]): string => `${over.map(nameOf).join(' and ')} usage has reached the threshold`

export function waitText(decision: Decision): string {
  if (decision.kind === 'pass') return ''
  if (decision.reason === 'missing') return `Waiting: no usage data. Next check at ${timeText(decision.until)}`
  return `Waiting: ${overText(decision.over)}. Resets at ${timeText(decision.until)}`
}

export function askText(decision: Decision): string {
  if (decision.kind === 'pass') return ''
  if (decision.reason === 'missing') return `No usage data. Next check at ${timeText(decision.until)}. What do you want to do?`
  return `Your ${overText(decision.over)}. Resets at ${timeText(decision.until)}. What do you want to do?`
}
