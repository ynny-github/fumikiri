// Stands in for Claude Code in the tests.

import type { On, SessionRateLimit, TurnStopReason } from 'claude-code'
import { mock } from 'claude-code/testing'

export const T0 = Date.UTC(2027, 0, 1)
/** Time until the window resets. Kept short because the waits really run. */
export const SPAN = 300_000

export const limit = (kind: string, percentUsed: number, resetsAt: number): SessionRateLimit => ({
  kind,
  percentUsed,
  resetsAt: new Date(resetsAt).toISOString(),
})

export type Platform = 'linux' | 'windows'

/** Stands in for Claude Code. Sleeping advances the clock, and each response takes the next entry of replies. */
export function world(on: On, replies: SessionRateLimit[][], authMethod = 'claude.ai', platform: Platform = 'linux', env: Record<string, string> = {}) {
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
  on('session.waitUntil', () => ({ value: undefined }))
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

export type Steps = { turn: { step: (e: never) => AsyncIterator<unknown> } }

export async function request($: unknown, extra: { agentId?: string } = {}): Promise<{ answer: string }> {
  const stream = ($ as Steps).turn.step({ turnId: 't', index: 0, model: 'claude-test', messageCount: 1, ...extra } as never)
  for (;;) {
    const { done, value } = await stream.next()
    if (done === true) return value as { answer: string }
  }
}

/** Collects the questions put to the person. fumikiri asks none anymore. */
export function questions(on: On): string[] {
  const asked: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    const question = e.questions[0]!.question
    asked.push(question)
    return { result: { answers: { [question]: '' } } } as never
  })
  return asked
}

/** Starts the session as Claude Code does, at the prompt or in a `-p` run. */
export async function start($: unknown, on: On, isInteractive: boolean): Promise<void> {
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  await ($ as { session: { start: (e: unknown) => Promise<unknown> } }).session.start({ cwd: '/w', surface: isInteractive ? 'terminal' : null, isInteractive })
}

export const command = (args: string, kind: 'composer' | 'sdk' | 'scheduled-trigger' | 'peer') => ({
  command: 'fumikiri',
  args,
  origin: { kind },
  presentation: { isFullscreen: false, columns: 80 },
})
export const typed = (args: string) => command(args, 'composer')
