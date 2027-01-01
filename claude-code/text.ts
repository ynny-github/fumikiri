// Text shown on screen.

import type { Decision, Limits, Readings, Waiting } from './core/decide.ts'
import type { RemoteState } from './remote.ts'

const NAMES: Record<string, string> = { five_hour: '5-hour', seven_day: 'weekly' }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** How a stopped request begins, whatever the reason. Other programs can look for this. */
export const STOPPED = 'fumikiri stopped here without sending the request'

export const nameOf = (kind: string): string => NAMES[kind] ?? kind

/** The window a person named in a command: `5h` or `weekly`, or the name shown on screen (`5-hour`). */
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

/** Why a request is held, and when that ends. */
function reasonText(decision: Waiting): string {
  if (decision.reason === 'missing') return `no usage data. Next check at ${timeText(decision.until)}`
  return `${overText(decision.over)}. Resets at ${timeText(decision.until)}`
}

export function waitText(decision: Decision): string {
  return decision.kind === 'pass' ? '' : `Waiting: ${reasonText(decision)}`
}

/** The answer of a request that was stopped instead of sent. A person at the prompt is told how to go on. */
export function stoppedText(decision: Waiting, interactive: boolean): string {
  const then = interactive ? 'To pick up where you left off, type "continue".' : 'Run it again after that.'
  return `${STOPPED}: ${reasonText(decision)}. ${then}`
}

/** The one line shown for a compaction that was stopped instead of run. */
export function skippedText(decision: Waiting): string {
  return `fumikiri stopped compaction without sending the request: ${reasonText(decision)}`
}

/** How sharing with other machines is going. Empty when it is off. */
export function remoteText(state: RemoteState | undefined): string {
  if (state === undefined) return ''
  if (state.problem !== undefined) return `Not sharing with other machines: ${state.problem}`
  return `Sharing with other machines, last at ${timeText(state.at)}`
}
