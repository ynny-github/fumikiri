// Claude Code の拡張。モデルに次のリクエストを送る直前で、枠の使用率を見て待たせる。

import type { EngineInterface, Register } from 'claude-code'
import { decide, newest, type Decision, type Limits, type Reading, type Readings } from '../core/decide.ts'
import { effectiveLimits, noOverride, refresh, relax, release, type Override } from '../core/override.ts'
import { STOP, STOPPED, WAIT, askText, usageText, waitText } from './text.ts'

const STORE_KEY = 'readings'

/**
 * 待っている間に確かめ直す間隔。確かめるたびに拡張の処理時間を約1ミリ秒使い、上限は40秒なので、
 * 週の枠を7日待っても収まるように、長い待ちでは延ばす。
 */
const pollMs = (waited: number): number => (waited < 600_000 ? 10_000 : 30_000)

// 緩和と解除はメモリにだけ置く。ファイルに書くと、別のエージェントが書き換えられる。
let limits: Limits = { five_hour: 80, seven_day: 90 }
let recheckMs = 10 * 60_000
let readings: Readings = {}
let missingSince: number | undefined
let missingReleased = false
let override: Override = noOverride
let exempt: boolean | undefined
let shown = ''

/** 眠っている待ちを起こす関数。/gate の操作や Esc をすぐに反映するために使う。 */
const sleepers = new Set<() => void>()

function wakeAll(): void {
  for (const wake of sleepers) wake()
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

/** 共有ファイルの中身のうち、使用率として読めるものだけを取り出す。 */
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

/** 同じマシンのほかのセッションに届いた値を取り込む。 */
async function loadShared($: EngineInterface): Promise<void> {
  try {
    const shared = await $.store.get(STORE_KEY)
    readings = newest(readings, validReadings(shared, await $.clock.now()))
  } catch {
    // 共有できなくても、自分に届いた値で判定できる。
  }
}

async function share($: EngineInterface): Promise<void> {
  await loadShared($)
  try {
    await $.store.set(STORE_KEY, readings)
  } catch {
    // 上と同じ。
  }
}

/** 返答に付いてきた使用率を覚える。 */
async function record($: EngineInterface): Promise<void> {
  const at = await $.clock.now()
  const got: Readings = {}
  for (const w of (await $.session.usage()).rateLimits) {
    const resetsAt = Date.parse(w.resetsAt ?? '')
    if (limits[w.kind] !== undefined && resetsAt > at) got[w.kind] = { percentUsed: w.percentUsed, resetsAt, at }
  }
  if (Object.keys(got).length === 0) {
    missingSince = at
    return
  }
  missingSince = undefined
  missingReleased = false
  readings = newest(readings, got)
  await share($)
}

/** サブスクの枠を使わないログインか。はっきり分かったときだけ true にする。 */
async function isExempt($: EngineInterface): Promise<boolean> {
  if (exempt !== undefined) return exempt
  try {
    const { stdout } = await $.process.run(['claude', 'auth', 'status'], { timeoutMs: 10_000 })
    const status = JSON.parse(stdout) as { authMethod?: string; apiProvider?: string }
    exempt = status.authMethod === 'api_key' || (status.apiProvider !== undefined && status.apiProvider !== 'firstParty')
  } catch {
    exempt = false
  }
  return exempt
}

/** 外のコマンドを待つ時間は、拡張の処理時間の上限に数えられない。wakeAll で途中でも起きる。 */
async function sleep($: EngineInterface, ms: number): Promise<void> {
  const before = await $.clock.now()
  let wake = (): void => {}
  const woken = new Promise<'woken'>(resolve => {
    wake = () => resolve('woken')
  })
  sleepers.add(wake)
  const slept = $.process.run(['sleep', (ms / 1000).toFixed(2)], { timeoutMs: ms + 5000 }).then(
    () => 'slept' as const,
    () => 'failed' as const,
  )
  const ended = await Promise.race([slept, woken])
  sleepers.delete(wake)
  if (ended === 'woken') return
  // sleep コマンドがすぐに終わったときに、空回りしないようにする。
  const rest = ms - ((await $.clock.now()) - before)
  if (rest > ms / 2) await $.clock.sleep(rest)
}

function show($: EngineInterface, text: string): void {
  if (text === shown) return
  shown = text
  $.ui.status(text)
}

/** 待つか止めるかを画面で聞く。答える人がいないときと、選ばれなかったときは待つ。 */
async function askToStop($: EngineInterface, question: string): Promise<boolean> {
  try {
    return (await $.ui.ask(question, { header: 'Quota', options: [WAIT, STOP] })) === STOP
  } catch {
    return false
  }
}

/** 枠が戻るまで待つ。待たずに止めることを人が選んだら 'stop' を返す。 */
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
      // 同時に待っているリクエストが続けて通らないように、次の確かめ直しを先へ送る。
      if (decision.reason === 'recheck') missingSince = now
      return 'go'
    }
    if (await isExempt($)) return 'go'
    show($, waitText(decision))
    if (canAsk && !asked) {
      asked = true
      // 答えを待たずに先へ進み、枠が戻ったら質問が残っていても続ける。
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

async function runCommand($: EngineInterface, args: string, byPerson: boolean): Promise<string> {
  const [verb = '', value = '', ...rest] = args.trim().split(/\s+/)
  await loadShared($)
  const now = await $.clock.now()
  const decision = decideNow(now)
  const status = (): string => {
    const after = decideNow(now)
    return [usageText(readings, effectiveLimits(limits, override), now), waitText(after)].filter(Boolean).join('\n')
  }

  if (verb === '') return status()
  if (!['relax', 'reset', 'release'].includes(verb) || rest.length > 0 || (verb !== 'relax' && value !== '')) {
    return 'Usage: /gate, /gate relax 95, /gate reset, /gate release'
  }
  if (!byPerson) return 'Only a person typing in this session can do that'

  if (verb === 'relax') {
    const percent = Number(value)
    if (value === '' || !(percent >= 1 && percent <= 100)) return 'The threshold must be a number from 1 to 100. Example: /gate relax 95'
    override = relax(override, limits, readings, percent, now)
    return `Thresholds for this session are now ${percent}% until each window resets\n${status()}`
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

/** 設定ファイルを手で直して数でなくなっていても、既定値で動かす。 */
const positive = (value: unknown, fallback: number): number => (Number(value) > 0 ? Number(value) : fallback)

export const register: Register = (on, options) => {
  limits = { five_hour: positive(options['fiveHourLimit'], 80), seven_day: positive(options['weeklyLimit'], 90) }
  recheckMs = positive(options['recheckMinutes'], 10) * 60_000

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'gate',
      description: 'Show quota usage. Use relax, reset or release to change how this session waits',
      argumentHint: '[relax 95 | reset | release]',
      immediate: true,
    })
    return started
  })

  on('turn.step', async function* ($, e, next) {
    // サブエージェントは、止めても親の作業が続くので聞かない。
    if ((await waitForQuota($, next.signal, e.agentId === undefined)) === 'stop') {
      show($, usageText(readings, effectiveLimits(limits, override), await $.clock.now()))
      yield { kind: 'text', index: 0, text: STOPPED }
      return { turnId: e.turnId, index: e.index, answer: STOPPED, toolUses: [], stopReason: 'end_turn', usage: null }
    }
    const result = yield* next(e)
    // stopReason がなければ、返答は届いていない。
    if (result.stopReason !== null) await record($)
    show($, usageText(readings, effectiveLimits(limits, override), await $.clock.now()))
    return result
  }).catch(async function* ($, e, next) {
    if (!next.called) $.ui.toast('Could not check the quota, so this request was sent without waiting')
    return yield* next(e)
  })

  // 会話の圧縮もモデルを呼ぶが、turn.step を通らない。
  on('session.compact', async ($, e, next) => {
    await waitForQuota($, next.signal, false)
    return next.signal.aborted ? { skip: 'Interrupted while waiting for the quota' } : next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'gate' }, async ($, e) => {
    const text = await runCommand($, e.args, e.origin.kind === 'composer')
    wakeAll()
    return { text }
  })
}
