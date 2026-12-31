import type { On, SessionRateLimit, TurnStopReason } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { STOPPED } from '../text.ts'

const T0 = Date.UTC(2027, 0, 1)
/** Time until the window resets. Kept short because the waits really run. */
const SPAN = 300_000

const limit = (kind: string, percentUsed: number, resetsAt: number): SessionRateLimit => ({
  kind,
  percentUsed,
  resetsAt: new Date(resetsAt).toISOString(),
})

type Platform = 'linux' | 'windows'

/** Stands in for Claude Code. Sleeping advances the clock, and each response takes the next entry of replies. */
function world(on: On, replies: SessionRateLimit[][], authMethod = 'claude.ai', platform: Platform = 'linux', env: Record<string, string> = {}) {
  const clock = mock.clock(on, { now: T0 })
  const w = {
    clock,
    /** The first word of every command run, in order. */
    commands: [] as string[],
    store: new Map<string, unknown>(),
    files: new Map<string, string>(),
    fileWrites: 0,
    failRename: false,
    sent: [] as number[],
    toasts: [] as string[],
    /** Every line pinned at the bottom of the screen, in order. */
    statuses: [] as string[],
    /** How the next responses end. Null stands for a request that got no response. */
    stopReason: 'end_turn' as TurnStopReason,
    /** What happens while waiting. Called on every sleep with the number of sleeps so far. */
    onSleep: async (_count: number): Promise<void> => {},
    sleeps: 0,
    failUsage: false,
  }
  let current: SessionRateLimit[] = []
  mock.env(on, { ...(platform === 'windows' ? { USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } : { HOME: '/home/me' }), ...env })
  on('session.info', () => ({ value: { transcriptPath: '/t', platform } }))
  on('fs.write', (_$, e) => {
    w.files.set(e.path, e.text)
    w.fileWrites++
    return { value: undefined }
  })
  on('fs.rename', (_$, e) => {
    if (w.failRename) return { deny: 'no' }
    w.files.set(e.to, w.files.get(e.from) ?? '')
    w.files.delete(e.from)
    return { value: undefined }
  })
  on('fs.remove', (_$, e) => {
    w.files.delete(e.path)
    return { value: undefined }
  })
  on('store.get', (_$, e) => ({ value: w.store.get(e.key) }))
  on('store.set', (_$, e) => {
    w.store.set(e.key, e.value)
    return { value: undefined }
  })
  on('ui.status', (_$, e) => {
    w.statuses.push(e.text ?? '')
    return { value: undefined }
  })
  on('ui.toast', (_$, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('session.usage', () => ({
    value: { startedAt: T0, context: {} as never, rateLimits: current.filter(l => Date.parse(l.resetsAt ?? '') > clock.now()) },
  }))
  on('process.run', async (_$, e) => {
    w.commands.push(e.argv[0]!)
    const done = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    const status = JSON.stringify({ authMethod, apiProvider: 'firstParty' })
    // The commands as each system runs them: `sleep` and `claude` with their arguments, or on Windows
    // PowerShell's Start-Sleep and `claude auth status` as one line for cmd.exe.
    if (platform === 'windows') {
      if (e.argv[0] === 'cmd.exe' && e.argv.slice(1, 4).join(' ') === '/d /s /c' && e.argv[4] === 'claude auth status') return done(status)
      const [exe, ...flags] = e.argv
      const ms = /^Start-Sleep -Milliseconds (\d+)$/.exec(flags.at(-1) ?? '')
      if (exe !== 'powershell.exe' || !flags.includes('-NoProfile') || flags.at(-2) !== '-Command' || ms === null) {
        return { value: { exitCode: 1, stdout: '', stderr: `not a Windows command: ${e.argv.join(' ')}`, isStdoutTruncated: false, isStderrTruncated: false } }
      }
      await w.onSleep(++w.sleeps)
      await clock.advance(Number(ms[1]))
      return done('')
    }
    if (e.argv[0] === 'claude') return done(status)
    await w.onSleep(++w.sleeps)
    await clock.advance(Number(e.argv[1]) * 1000)
    return done('')
  })
  on('turn.step', async function* (_$, e) {
    w.sent.push(clock.now() - T0)
    current = replies[Math.min(w.sent.length, replies.length) - 1] ?? []
    if (w.stopReason === null) return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
    yield { kind: 'text', index: 0, text: 'ok' }
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  return w
}

type Steps = { turn: { step: (e: never) => AsyncIterator<unknown> } }

async function request($: unknown, extra: { agentId?: string } = {}): Promise<{ answer: string }> {
  const stream = ($ as Steps).turn.step({ turnId: 't', index: 0, model: 'claude-test', messageCount: 1, ...extra } as never)
  for (;;) {
    const { done, value } = await stream.next()
    if (done === true) return value as { answer: string }
  }
}

/** Collects the questions put to the person. fumikiri asks none anymore. */
function questions(on: On): string[] {
  const asked: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    const question = e.questions[0]!.question
    asked.push(question)
    return { result: { answers: { [question]: '' } } } as never
  })
  return asked
}

/** Starts the session as Claude Code does, at the prompt or in a `-p` run. */
async function start($: unknown, on: On, isInteractive: boolean): Promise<void> {
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  await ($ as { session: { start: (e: unknown) => Promise<unknown> } }).session.start({ cwd: '/w', surface: isInteractive ? 'terminal' : null, isInteractive })
}

const command = (args: string, kind: 'composer' | 'sdk' | 'scheduled-trigger' | 'peer') => ({
  command: 'fumikiri',
  args,
  origin: { kind },
  presentation: { isFullscreen: false, columns: 80 },
})
const typed = (args: string) => command(args, 'composer')

describe('waiting', () => {
  test('passes the first request, then waits until the reset at or above the threshold, without asking', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)], [limit('five_hour', 3, T0 + 6 * SPAN)]])
    const asked = questions(on)
    await request($)
    await request($)
    await request($)
    expect(w.sent[0]).toBe(0)
    expect(w.sent[1]! >= SPAN && w.sent[1]! < SPAN + 5000).toBe(true)
    expect(w.sent[2]).toBe(w.sent[1])
    expect(asked).toEqual([])
  })

  test('waits again if usage is still over the threshold after the reset', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)], [limit('five_hour', 85, T0 + 2 * SPAN)]])
    for (let i = 0; i < 3; i++) await request($)
    expect(w.sent[2]! >= 2 * SPAN).toBe(true)
  })

  test('holds compaction too, and shows the usage again afterwards', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)]])
    const messages = [{ role: 'user' as const, text: 'x', toolUses: [] }]
    let compactedAt = -1
    on('session.compact', () => {
      compactedAt = w.clock.now() - T0
      return { messages }
    })
    await request($)
    await $.session.compact({ trigger: 'auto', messages })
    expect(compactedAt >= SPAN).toBe(true)
    expect(w.statuses.some(s => s.startsWith('Waiting'))).toBe(true)
    expect(w.statuses.at(-1)).toBe('No usage data yet')
  })

  test('holds the next request after a refusal at the limit, and tells other sessions', async ($, on) => {
    const w = world(on, [[limit('five_hour', 50, T0 + SPAN)], [limit('five_hour', 100, T0 + SPAN)]])
    await request($)
    w.stopReason = null
    await request($)
    expect(w.sent).toEqual([0, 0])
    expect((w.store.get('readings.v1') as { five_hour: { percentUsed: number } }).five_hour.percentUsed).toBe(100)
    w.stopReason = 'end_turn'
    await request($)
    expect(w.sent[2]! >= SPAN).toBe(true)
  })

  test('does not take the old usage for new when a request got no response', async ($, on) => {
    const w = world(on, [[limit('five_hour', 50, T0 + SPAN)]])
    await request($)
    await w.clock.advance(1000)
    w.stopReason = null
    await request($)
    expect((w.store.get('readings.v1') as { five_hour: { at: number } }).five_hour.at).toBe(T0)
  })

  test('a 7-day wait takes few enough checks to fit the time the hook may use', { timeoutMs: 120_000 }, async ($, on) => {
    const week = 7 * 24 * 3_600_000
    const w = world(on, [[limit('seven_day', 95, T0 + week)], [limit('seven_day', 1, T0 + 2 * week)]])
    await request($)
    await request($)
    expect(w.sent[1]).toBe(week)
    // Each check costs about 1 ms of the hook's own time, and a build may allow 10 s in all.
    expect(w.sleeps < 2500).toBe(true)
    expect(w.toasts).toEqual([])
  })

  test('holds subagents too', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)]])
    await request($)
    await request($, { agentId: 'a1' })
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('takes thresholds from the settings', { options: { fiveHourLimit: 95 } }, async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)]])
    await request($)
    await request($)
    expect(w.sent).toEqual([0, 0])
  })

  test('shows the line at the bottom of the screen from the start', async ($, on) => {
    const w = world(on, [[]])
    await start($, on, true)
    expect(w.statuses.at(-1)).toBe('No usage data yet')
    w.store.set('readings.v1', { five_hour: { percentUsed: 42, resetsAt: T0 + SPAN, at: T0 - 1 } })
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    expect(w.statuses.at(-1)).toBe('5-hour 42% (threshold 80%)')
  })

  test('waits on a reading from another session', async ($, on) => {
    const w = world(on, [[limit('five_hour', 10, T0 + 5 * SPAN)]])
    w.store.set('readings.v1', { five_hour: { percentUsed: 90, resetsAt: T0 + SPAN, at: T0 - 1 } })
    await request($)
    expect(w.sent[0]! >= SPAN).toBe(true)
  })

  test('works with a broken shared file', async ($, on) => {
    const w = world(on, [[limit('five_hour', 10, T0 + SPAN)]])
    w.store.set('readings.v1', { five_hour: 'x', seven_day: { percentUsed: 99, resetsAt: T0 + SPAN, at: T0 + SPAN } })
    await request($)
    expect(w.sent).toEqual([0])
  })
})

describe('stop mode', () => {
  const over = [[limit('five_hour', 92, T0 + SPAN)], [limit('five_hour', 3, T0 + 6 * SPAN)]]
  const stop = { options: { mode: 'stop' } }

  test('stops without sending, says why, and stops again until the reset', stop, async ($, on) => {
    const w = world(on, over)
    const asked = questions(on)
    await request($)
    const { answer } = await request($)
    expect(answer.startsWith(STOPPED)).toBe(true)
    expect(answer).toMatch(/5-hour usage has reached the threshold\. Resets at Jan 1, \d\d:\d\d\. To pick up where you left off, type "continue"\.$/)
    expect((await request($)).answer).toBe(answer)
    expect(w.sent).toEqual([0])
    expect(w.statuses.some(s => s.startsWith('Waiting'))).toBe(false)
    await w.clock.advance(SPAN)
    await request($)
    expect(w.sent).toEqual([0, SPAN])
    expect(asked).toEqual([])
  })

  test('tells a -p run to run again instead of typing continue', stop, async ($, on) => {
    world(on, over)
    await start($, on, false)
    await request($)
    const { answer } = await request($)
    expect(answer.startsWith(STOPPED)).toBe(true)
    expect(answer.endsWith('Run it again after that.')).toBe(true)
    expect(answer.includes('continue')).toBe(false)
  })

  test('stops a subagent, and then its parent at the next request', stop, async ($, on) => {
    const w = world(on, over)
    await request($)
    expect((await request($, { agentId: 'a1' })).answer.startsWith(STOPPED)).toBe(true)
    expect((await request($)).answer.startsWith(STOPPED)).toBe(true)
    expect(w.sent).toEqual([0])
  })

  test('skips compaction with one line saying why', stop, async ($, on) => {
    const w = world(on, over)
    const messages = [{ role: 'user' as const, text: 'x', toolUses: [] }]
    let compacted = 0
    on('session.compact', () => {
      compacted++
      return { messages }
    })
    await request($)
    for (const trigger of ['auto', 'manual'] as const) {
      const result = await $.session.compact({ trigger, messages })
      expect(result.skip).toMatch(/^fumikiri stopped compaction without sending the request: 5-hour usage has reached the threshold\. Resets at Jan 1, \d\d:\d\d$/)
    }
    expect(compacted).toBe(0)
    expect(w.clock.now()).toBe(T0)
  })

  test('stops without usage data too, until the next check', { options: { mode: 'stop', recheckMinutes: 5 } }, async ($, on) => {
    const w = world(on, [[]])
    await request($)
    const { answer } = await request($)
    expect(answer).toMatch(/^fumikiri stopped here without sending the request: no usage data\. Next check at Jan 1, \d\d:05\./)
    await w.clock.advance(300_000)
    await request($)
    expect(w.sent).toEqual([0, 300_000])
  })

  test('FUMIKIRI_MODE overrides the settings', { options: { mode: 'wait' } }, async ($, on) => {
    const w = world(on, over, 'claude.ai', 'linux', { FUMIKIRI_MODE: 'stop' })
    await request($)
    expect((await request($)).answer.startsWith(STOPPED)).toBe(true)
    expect(w.sent).toEqual([0])
  })

  test('FUMIKIRI_MODE=wait waits although the settings say stop', stop, async ($, on) => {
    const w = world(on, over, 'claude.ai', 'linux', { FUMIKIRI_MODE: 'WAIT' })
    await request($)
    await request($)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('a setting that is neither wait nor stop means wait', { options: { mode: 'maybe' } }, async ($, on) => {
    const w = world(on, over, 'claude.ai', 'linux', { FUMIKIRI_MODE: 'later' })
    await request($)
    await request($)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('mode stop typed while waiting stops at once, and mode wait waits again', async ($, on) => {
    const w = world(on, over)
    await request($)
    w.onSleep = async n => {
      if (n === 3) await $.command.run(typed('mode stop'))
    }
    const { answer } = await request($)
    expect(answer.startsWith(STOPPED)).toBe(true)
    expect(w.sent).toEqual([0])
    expect(w.clock.now() - T0 < 60_000).toBe(true)
    w.onSleep = async () => {}
    expect((await $.command.run(typed('mode wait'))).text).toMatch(/^This session now waits at the threshold\n5-hour 92%/)
    await request($)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('mode stop typed in this session overrides FUMIKIRI_MODE', async ($, on) => {
    const w = world(on, over, 'claude.ai', 'linux', { FUMIKIRI_MODE: 'wait' })
    await request($)
    await $.command.run(typed('mode stop'))
    expect((await request($)).answer.startsWith(STOPPED)).toBe(true)
    expect(w.sent).toEqual([0])
  })

  test('shows the mode, and only a person can change it', stop, async ($, on) => {
    world(on, over, 'claude.ai', 'linux')
    await request($)
    const text = async (args: string, kind: 'composer' | 'sdk' = 'composer') => (await $.command.run(command(args, kind))).text ?? ''
    expect(await text('mode', 'sdk')).toBe('At the threshold this session stops (from the settings)')
    expect(await text('')).toMatch(/\nAt the threshold this session stops \(from the settings\)$/)
    expect(await text('mode wait', 'sdk')).toMatch(/^Only a person/)
    expect(await text('mode wait')).toMatch(/^This session now waits at the threshold\n5-hour 92%/)
    expect(await text('mode')).toBe('At the threshold this session waits (set with /fumikiri mode)')
    expect(await text('')).toMatch(/Resets at Jan 1, \d\d:\d\d$/)
    expect(await text('mode later')).toMatch(/must be wait or stop/)
    expect(await text('mode stop now')).toMatch(/^Usage:/)
  })
})

describe('usage file', () => {
  const path = '/home/me/.local/state/fumikiri/claude-code.json'

  test('is written for other programs, with nothing left beside it', async ($, on) => {
    const w = world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    await request($)
    expect([...w.files.keys()]).toEqual([path])
    expect(JSON.parse(w.files.get(path)!)).toEqual({
      schemaVersion: 1,
      updatedAt: '2027-01-01T00:00:00.000Z',
      windows: { five_hour: { percentUsed: 7, resetsAt: '2027-01-01T00:05:00.000Z', observedAt: '2027-01-01T00:00:00.000Z' } },
    })
  })

  test('is written when a value changes, and otherwise once a minute', async ($, on) => {
    const w = world(on, [[limit('five_hour', 7, T0 + SPAN)], [limit('five_hour', 7, T0 + SPAN)], [limit('five_hour', 8, T0 + SPAN)]])
    await request($)
    await request($)
    expect(w.fileWrites).toBe(1)
    await request($)
    expect(w.fileWrites).toBe(2)
    await w.clock.advance(59_999)
    await request($)
    expect(w.fileWrites).toBe(2)
    await w.clock.advance(1)
    await request($)
    expect(w.fileWrites).toBe(3)
  })

  test('does not stop requests, or leave a part behind, when it cannot be written', async ($, on) => {
    const w = world(on, [[limit('five_hour', 7, T0 + SPAN)]])
    w.failRename = true
    await request($)
    await request($)
    expect(w.sent).toEqual([0, 0])
    expect(w.files.size).toBe(0)
    expect(w.toasts).toEqual([])
  })
})

describe('no usage data', () => {
  test('lets one request through per interval', { options: { recheckMinutes: 5 } }, async ($, on) => {
    const w = world(on, [[]])
    for (let i = 0; i < 3; i++) await request($)
    expect(w.sent[1]! >= 300_000 && w.sent[1]! < 310_000).toBe(true)
    expect(w.sent[2]! >= 600_000 && w.sent[2]! < 620_000).toBe(true)
  })

  test('lets only one of several waiting requests through', { options: { recheckMinutes: 1 } }, async ($, on) => {
    const w = world(on, [[]])
    await request($)
    await Promise.all([request($), request($)])
    expect(w.sent).toHaveLength(3)
    expect(w.sent[2]! - w.sent[1]! >= 50_000).toBe(true)
  })

  for (const method of ['api_key', 'api_key_helper', 'console']) {
    test(`does not hold ${method} logins`, async ($, on) => {
      const w = world(on, [[]], method)
      for (let i = 0; i < 3; i++) await request($)
      expect(w.sent).toEqual([0, 0, 0])
    })
  }

  test('does not start holding when a request got no response', async ($, on) => {
    const w = world(on, [[]])
    w.stopReason = null
    for (let i = 0; i < 3; i++) await request($)
    expect(w.sent).toEqual([0, 0, 0])
  })

  test('does not hold API key logins on readings from other sessions', async ($, on) => {
    const w = world(on, [[]], 'api_key')
    w.store.set('readings.v1', { five_hour: { percentUsed: 99, resetsAt: T0 + SPAN, at: T0 - 1 } })
    await request($)
    expect(w.sent).toEqual([0])
  })
})

describe('Windows', () => {
  const over = [[limit('five_hour', 92, T0 + SPAN)], [limit('five_hour', 3, T0 + 6 * SPAN)]]

  test('waits with PowerShell, and the wait still ends at the reset', async ($, on) => {
    const w = world(on, over, 'claude.ai', 'windows')
    await request($)
    await request($)
    expect(w.sent[1]! >= SPAN && w.sent[1]! < SPAN + 5000).toBe(true)
    expect(w.sleeps > 0).toBe(true)
    expect(w.commands.includes('sleep')).toBe(false)
    expect(w.toasts).toEqual([])
  })

  test('a command typed while PowerShell waits takes effect at once', async ($, on) => {
    const w = world(on, over, 'claude.ai', 'windows')
    await request($)
    w.onSleep = async n => {
      if (n === 3) await $.command.run(typed('threshold 95'))
    }
    await request($)
    expect(w.sent[1]! < 60_000).toBe(true)
  })

  test('reads the login through cmd.exe, so API key logins are not held', async ($, on) => {
    const w = world(on, [[]], 'api_key', 'windows')
    for (let i = 0; i < 3; i++) await request($)
    expect(w.sent).toEqual([0, 0, 0])
    expect(w.commands).toEqual(['cmd.exe'])
  })

  test('writes the usage file under the local application data folder', async ($, on) => {
    const w = world(on, over, 'claude.ai', 'windows')
    await request($)
    // The engine running this test resolves paths as its own system does, where `C:\...` is not absolute.
    const files = [...w.files.keys()]
    expect(files.length).toBe(1)
    expect(files[0]!.endsWith('C:\\Users\\me\\AppData\\Local\\fumikiri\\claude-code.json')).toBe(true)
  })

  test('uses sleep and the claude command everywhere else', async ($, on) => {
    const w = world(on, over)
    await request($)
    await request($)
    expect(w.commands[0]).toBe('claude')
    expect(w.commands.includes('sleep')).toBe(true)
    expect(w.commands.includes('powershell.exe')).toBe(false)
  })
})

describe('/fumikiri', () => {
  const over = [[limit('five_hour', 92, T0 + SPAN)]]

  test('continues a waiting request when a person raises the threshold', async ($, on) => {
    const w = world(on, over)
    await request($)
    w.onSleep = async n => {
      if (n === 3) await $.command.run(typed('threshold 95'))
    }
    await request($)
    expect(w.sent[1]! < 60_000).toBe(true)
  })

  test('rejects threshold and release unless a person typed them', async ($, on) => {
    const w = world(on, over)
    await request($)
    const answers: string[] = []
    w.onSleep = async n => {
      if (n > 2) return
      for (const kind of ['sdk', 'scheduled-trigger', 'peer'] as const) {
        answers.push((await $.command.run(command(n === 1 ? 'threshold 95' : 'release', kind))).text ?? '')
      }
    }
    await request($)
    expect(answers).toHaveLength(6)
    expect(answers.every(a => a.includes('Only a person'))).toBe(true)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('does not write the session threshold to the shared file', async ($, on) => {
    const w = world(on, over)
    await request($)
    await $.command.run(typed('threshold 95'))
    await request($)
    expect([...w.store.keys()]).toEqual(['readings.v1'])
    expect(JSON.stringify(w.store.get('readings.v1')).includes('95')).toBe(false)
  })

  test('passes until the reset after release, then uses the normal threshold', async ($, on) => {
    const next = limit('five_hour', 90, T0 + 3 * SPAN)
    const w = world(on, [...over, ...over, [next]])
    await request($)
    await $.command.run(typed('release'))
    await request($)
    expect(w.sent[1]).toBe(0)
    await w.clock.advance(SPAN)
    await request($)
    await request($)
    expect(w.sent[2]).toBe(SPAN)
    expect(w.sent[3]! >= 3 * SPAN).toBe(true)
  })

  test('threshold after release takes effect', async ($, on) => {
    const w = world(on, over)
    await request($)
    await $.command.run(typed('release'))
    await $.command.run(typed('threshold 90'))
    await request($)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('release after threshold takes effect', async ($, on) => {
    const w = world(on, over)
    await request($)
    await $.command.run(typed('threshold 90'))
    await $.command.run(typed('release'))
    await request($)
    expect(w.sent).toEqual([0, 0])
  })

  test('updates the line at the bottom of the screen after a command', async ($, on) => {
    const w = world(on, over)
    await request($)
    expect(w.statuses.at(-1)).toBe('5-hour 92% (threshold 80%)')
    await $.command.run(typed('threshold 95'))
    expect(w.statuses.at(-1)).toBe('5-hour 92% (threshold 95%)')
    await $.command.run(typed('release'))
    expect(w.statuses.at(-1)).toBe('5-hour 92% (threshold 95%)')
    await $.command.run(typed('reset'))
    expect(w.statuses.at(-1)).toBe('5-hour 92% (threshold 80%)')
  })

  test('sets the threshold of one window at a time when it is named', async ($, on) => {
    const w = world(on, over)
    await request($)
    expect((await $.command.run(typed('threshold weekly 95'))).text).toMatch(/^The weekly threshold for this session is now 95%/)
    expect(w.statuses.at(-1)).toBe('5-hour 92% (threshold 80%)')
    await $.command.run(typed('threshold 5h 95'))
    expect(w.statuses.at(-1)).toBe('5-hour 92% (threshold 95%)')
    await request($)
    expect(w.sent).toEqual([0, 0])
    // The name shown on screen works too.
    await $.command.run(typed('threshold 5-hour 93'))
    expect(w.statuses.at(-1)).toBe('5-hour 92% (threshold 93%)')
  })

  test('restores the thresholds on reset', async ($, on) => {
    const w = world(on, over)
    await request($)
    await $.command.run(typed('threshold 95'))
    await $.command.run(typed('reset'))
    await request($)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('reports status and usage errors', async ($, on) => {
    world(on, over)
    await request($)
    const text = async (args: string) => (await $.command.run(typed(args))).text ?? ''
    expect(await text('')).toMatch(/5-hour 92% \(threshold 80%\)\nWaiting: 5-hour usage has reached the threshold/)
    for (const bad of ['threshold', 'threshold abc', 'threshold 0', 'threshold 101', 'threshold weekly 101']) expect(await text(bad)).toMatch(/from 1 to 100/)
    for (const bad of ['stop', 'relax 95', 'threshold monthly 95', 'threshold weekly 95 x', 'reset 95']) expect(await text(bad)).toMatch(/^Usage:/)
  })
})
