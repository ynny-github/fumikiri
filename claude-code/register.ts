// Claude Code mod. Checks quota usage right before each model request and holds the request if needed.

import type { EngineInterface, Register } from 'claude-code'
import { decide, newest, type Decision, type Limits, type Reading, type Readings } from './core/decide.ts'
import { effectiveLimits, noOverride, refresh, relax, release, type Override } from './core/override.ts'
import { dueWrite, usageFile, type Written } from './core/usage-file.ts'
import { STOP, STOPPED, WAIT, askText, kindOf, nameOf, usageText, waitText } from './text.ts'

/**
 * Where sessions share readings. The version is in the key because sessions of different versions run side by
 * side: each reads and writes only the format it knows. Raise it whenever the format of a reading changes.
 */
const STORE_KEY = 'readings.v1'

/**
 * How often to check again while waiting. Each check uses about 1 ms of the mod's own time, which is
 * capped at 10 s per request (40 s in builds without a JIT), so long waits poll less often. A 7-day wait
 * for the weekly window takes about 2,200 checks this way, which fits several times over. Checking every
 * 30 s would take about 20,000 checks, and a 10 s cap could run out. Commands and Esc wake the wait at
 * once, and the sleep never lasts past the reset, so the interval delays nothing else.
 */
const pollMs = (waited: number): number => (waited < 600_000 ? 10_000 : waited < 3_600_000 ? 30_000 : 300_000)

// Relaxed and released thresholds live in memory only. In a file, another agent could change them.
let limits: Limits = { five_hour: 80, seven_day: 90 }
let recheckMs = 10 * 60_000
let readings: Readings = {}
let missingSince: number | undefined
let missingReleased = false
let override: Override = noOverride
let exempt: boolean | undefined
let shown = ''
let written: Written | undefined
/** Whether the engine runs on Windows, read once. Not knowing reads as no: every other system has `sleep`. */
let windows: Promise<boolean> | undefined

/** Wakes sleeping waits, so that /fumikiri commands and Esc take effect at once. */
const sleepers = new Set<() => void>()

function wakeAll(): void {
  for (const wake of sleepers) wake()
}

async function isWindows($: EngineInterface): Promise<boolean> {
  windows ??= (async () => {
    try {
      return (await $.session.info()).platform === 'windows'
    } catch {
      return false
    }
  })()
  return windows
}

function decideNow(now: number): Decision {
  override = refresh(override, readings, now)
  return decide({
    readings,
    limits: effectiveLimits(limits, override),
    now,
    missingSince: missingReleased ? undefined : missingSince,
    recheckMs,
  })
}

/** Keeps only the entries of the shared file that are valid readings. */
function validReadings(value: unknown, now: number): Readings {
  const valid: Readings = {}
  if (typeof value !== 'object' || value === null) return valid
  for (const kind of Object.keys(limits)) {
    const r = (value as Record<string, Partial<Reading> | undefined>)[kind]
    if (typeof r?.percentUsed !== 'number' || typeof r.resetsAt !== 'number' || typeof r.at !== 'number') continue
    if (r.at <= now) valid[kind] = { percentUsed: r.percentUsed, resetsAt: r.resetsAt, at: r.at }
  }
  return valid
}

/** Loads readings that reached other sessions on this machine. Of two at the same time, this session's own stays. */
async function loadShared($: EngineInterface): Promise<void> {
  try {
    const shared = await $.store.get(STORE_KEY)
    readings = newest(validReadings(shared, await $.clock.now()), readings)
  } catch {
    // Without sharing, this session still has its own readings.
  }
}

async function share($: EngineInterface): Promise<void> {
  await loadShared($)
  try {
    await $.store.set(STORE_KEY, readings)
  } catch {
    // Same as above.
  }
}

/** Where other programs find the usage: the state folder on macOS and Linux, and local application data on Windows. */
async function usagePath($: EngineInterface): Promise<string | undefined> {
  if (await isWindows($)) {
    const local = await $.env.get('LOCALAPPDATA')
    return local ? `${local}\\fumikiri\\claude-code.json` : undefined
  }
  const home = await $.env.get('HOME')
  return home ? `${home}/.local/state/fumikiri/claude-code.json` : undefined
}

/** Writes the file that other programs read. It is moved into place, so that they never see half of it. */
async function publish($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const file = usageFile(readings, now)
  const due = dueWrite(file, written, now)
  if (due === undefined) return
  // Set before writing, so that parallel requests do not write the same thing, and a failure is not retried at once.
  written = due
  try {
    const path = await usagePath($)
    if (path === undefined) return
    const part = `${path}.${crypto.randomUUID()}.tmp`
    try {
      await $.fs.write(part, `${JSON.stringify(file, null, 2)}\n`)
      await $.fs.rename(part, path)
    } catch {
      await $.fs.remove(part)
    }
  } catch {
    // Holding requests does not depend on this file.
  }
}

/**
 * Records the usage that came with a response. A request that got no response (`answered` false) may still
 * have brought new usage: a refusal at the limit comes with the usage that caused it. Without a response, a
 * reading equal to the one already held is the old one again, so it is not stamped as new, and no usage
 * data says nothing about whether the login has any.
 */
async function record($: EngineInterface, answered: boolean): Promise<void> {
  const at = await $.clock.now()
  const got: Readings = {}
  for (const w of (await $.session.usage()).rateLimits) {
    const resetsAt = Date.parse(w.resetsAt ?? '')
    if (limits[w.kind] === undefined || !(resetsAt > at)) continue
    const held = readings[w.kind]
    if (!answered && held !== undefined && held.percentUsed === w.percentUsed && held.resetsAt === resetsAt) continue
    got[w.kind] = { percentUsed: w.percentUsed, resetsAt, at }
  }
  if (Object.keys(got).length === 0) {
    if (answered) missingSince = at
    return
  }
  missingSince = undefined
  missingReleased = false
  readings = newest(readings, got)
  await share($)
  await publish($)
}

/**
 * Logins that bill API usage instead of a subscription: an API key, set directly or by an `apiKeyHelper`,
 * and an Anthropic Console account (`claude auth login --console`).
 */
const API_BILLED_METHODS = ['api_key', 'api_key_helper', 'console']

/**
 * Commands run without a shell. On Windows, Claude Code installed with npm is `claude.cmd`, which only cmd.exe
 * can start; the native install is `claude.exe`, which cmd.exe starts as well.
 */
async function authStatusCommand($: EngineInterface): Promise<string[]> {
  return (await isWindows($)) ? ['cmd.exe', '/d', '/s', '/c', 'claude auth status'] : ['claude', 'auth', 'status']
}

/** Whether this login does not use the subscription quota. True only when that is certain. */
async function isExempt($: EngineInterface): Promise<boolean> {
  if (exempt !== undefined) return exempt
  try {
    const { stdout } = await $.process.run(await authStatusCommand($), { timeoutMs: 10_000 })
    const status = JSON.parse(stdout) as { authMethod?: string; apiProvider?: string }
    exempt =
      API_BILLED_METHODS.includes(status.authMethod ?? '') || (status.apiProvider !== undefined && status.apiProvider !== 'firstParty')
  } catch {
    exempt = false
  }
  return exempt
}

/** A command that waits `ms`: `sleep`, or on Windows, which has none, PowerShell's Start-Sleep. */
async function sleepCommand($: EngineInterface, ms: number): Promise<string[]> {
  if (await isWindows($)) {
    return ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Start-Sleep -Milliseconds ${Math.round(ms)}`]
  }
  return ['sleep', (ms / 1000).toFixed(2)]
}

/** Time spent in an external command does not count toward the mod's own time. wakeAll ends it early. */
async function sleep($: EngineInterface, ms: number): Promise<void> {
  const before = await $.clock.now()
  let wake = (): void => {}
  const woken = new Promise<'woken'>(resolve => {
    wake = () => resolve('woken')
  })
  sleepers.add(wake)
  const slept = $.process.run(await sleepCommand($, ms), { timeoutMs: ms + 5000 }).then(
    () => 'slept' as const,
    () => 'failed' as const,
  )
  const ended = await Promise.race([slept, woken])
  sleepers.delete(wake)
  if (ended === 'woken') return
  // Avoid a busy loop if the sleep command returns at once.
  const rest = ms - ((await $.clock.now()) - before)
  if (rest > ms / 2) await $.clock.sleep(rest)
}

function show($: EngineInterface, text: string): void {
  if (text === shown) return
  shown = text
  $.ui.status(text)
}

/** Shows the usage, or what a wait that is still going on is waiting for. */
async function showStatus($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const waiting = sleepers.size > 0 ? waitText(decideNow(now)) : ''
  show($, waiting || usageText(readings, effectiveLimits(limits, override), now))
}

/** Asks whether to wait or stop. Waits if nobody can answer or nothing is chosen. */
async function askToStop($: EngineInterface, question: string): Promise<boolean> {
  try {
    return (await $.ui.ask(question, { header: 'Quota', options: [WAIT, STOP] })) === STOP
  } catch {
    return false
  }
}

/** Waits until the quota resets. Returns 'stop' if a person chose not to wait. */
async function waitForQuota($: EngineInterface, signal: AbortSignal, canAsk: boolean): Promise<'go' | 'stop'> {
  const start = await $.clock.now()
  let asked = false
  let stop = false
  signal.addEventListener('abort', wakeAll, { once: true })
  for (;;) {
    await loadShared($)
    const now = await $.clock.now()
    const decision = decideNow(now)
    if (decision.kind === 'pass') {
      // Push the next recheck back, so that other waiting requests do not follow this one through.
      if (decision.reason === 'recheck') missingSince = now
      return 'go'
    }
    if (await isExempt($)) return 'go'
    show($, waitText(decision))
    if (canAsk && !asked) {
      asked = true
      // Do not block on the answer. When the quota resets, continue even if the question is still open.
      void askToStop($, askText(decision)).then(chosen => {
        stop = chosen
        if (chosen) wakeAll()
      })
    }
    if (!stop) await sleep($, Math.max(100, Math.min(pollMs(now - start), decision.until - now)))
    if (signal.aborted) return 'go'
    if (stop) return 'stop'
  }
}

const USAGE = 'Usage: /fumikiri, /fumikiri threshold 95, /fumikiri threshold weekly 95, /fumikiri threshold 5h 95, /fumikiri reset, /fumikiri release'

async function runCommand($: EngineInterface, args: string, byPerson: boolean): Promise<string> {
  const [verb = '', ...rest] = args.trim().split(/\s+/)
  await loadShared($)
  const now = await $.clock.now()
  const decision = decideNow(now)
  const status = (): string => {
    const after = decideNow(now)
    return [usageText(readings, effectiveLimits(limits, override), now), waitText(after)].filter(Boolean).join('\n')
  }

  if (verb === '') return status()
  if (!['threshold', 'reset', 'release'].includes(verb) || (verb !== 'threshold' && rest.length > 0) || rest.length > 2) return USAGE
  if (!byPerson) return 'Only a person typing in this session can do that'

  if (verb === 'threshold') {
    // `threshold 95` for every window, or `threshold weekly 95` for one.
    const [first = '', second] = rest
    const kind = second === undefined ? undefined : kindOf(first)
    if (second !== undefined && kind === undefined) return USAGE
    const value = second ?? first
    const percent = Number(value)
    if (value === '' || !(percent >= 1 && percent <= 100)) return 'The threshold must be a number from 1 to 100. Example: /fumikiri threshold 95'
    override = relax(override, limits, readings, percent, now, kind === undefined ? Object.keys(limits) : [kind])
    const changed = kind === undefined ? 'Thresholds for this session are' : `The ${nameOf(kind)} threshold for this session is`
    return `${changed} now ${percent}% until the window resets\n${status()}`
  }
  if (verb === 'reset') {
    override = noOverride
    missingReleased = false
    return `Thresholds are back to normal\n${status()}`
  }
  if (decision.kind === 'pass') return `Nothing is being held right now\n${status()}`
  if (decision.reason === 'missing') {
    missingReleased = true
    return 'Requests will go through until usage data arrives'
  }
  override = release(override, readings, decision.over, now)
  return `This session will not be held until the window resets\n${status()}`
}

/** Falls back to the default if the settings file was edited to something that is not a number. */
const positive = (value: unknown, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback)

export const register: Register = (on, options) => {
  limits = { five_hour: positive(options['fiveHourLimit'], 80), seven_day: positive(options['weeklyLimit'], 90) }
  recheckMs = positive(options['recheckMinutes'], 10) * 60_000

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'fumikiri',
      description: 'Show quota usage. Use threshold, reset or release to change how this session waits',
      argumentHint: '[threshold [5h|weekly] 95 | reset | release]',
      immediate: true,
    })
    // Show the line at the bottom of the screen from the start, with what other sessions have used.
    await loadShared($)
    await showStatus($)
    return started
  })

  on('turn.step', async function* ($, e, next) {
    // Subagents are not asked: stopping one would not stop its parent.
    if ((await waitForQuota($, next.signal, e.agentId === undefined)) === 'stop') {
      await showStatus($)
      yield { kind: 'text', index: 0, text: STOPPED }
      return { turnId: e.turnId, index: e.index, answer: STOPPED, toolUses: [], stopReason: 'end_turn', usage: null }
    }
    const result = yield* next(e)
    // Without a stopReason, no response arrived, but a refusal at the limit still brings usage.
    await record($, result.stopReason !== null)
    await showStatus($)
    return result
  }).catch(async function* ($, e, next) {
    if (!next.called) $.ui.toast('Could not check the quota, so this request was sent without waiting')
    return yield* next(e)
  })

  // Compaction calls the model too, but does not go through turn.step.
  on('session.compact', async ($, e, next) => {
    await waitForQuota($, next.signal, false)
    await showStatus($)
    return next.signal.aborted ? { skip: 'Interrupted while waiting for the quota' } : next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'fumikiri' }, async ($, e) => {
    const text = await runCommand($, e.args, e.origin.kind === 'composer')
    wakeAll()
    await showStatus($)
    return { text }
  })
}
