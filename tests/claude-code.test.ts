import type { On, SessionRateLimit } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import { STOP, STOPPED, WAIT } from '../claude-code/text.ts'

const T0 = Date.UTC(2027, 0, 1)
/** 枠が戻るまでの時間。待ちを本当に回すので、短くしてある。 */
const SPAN = 300_000

const limit = (kind: string, percentUsed: number, resetsAt: number): SessionRateLimit => ({
  kind,
  percentUsed,
  resetsAt: new Date(resetsAt).toISOString(),
})

/** Claude Code の代わり。sleep は時計を進め、返答のたびに replies の順で使用率が変わる。 */
function world(on: On, replies: SessionRateLimit[][], authMethod = 'claude.ai') {
  const clock = mock.clock(on, { now: T0 })
  const w = {
    clock,
    store: new Map<string, unknown>(),
    sent: [] as number[],
    toasts: [] as string[],
    /** 待っている間に起きること。sleep のたびに、待った回数を渡して呼ぶ。 */
    onSleep: async (_count: number): Promise<void> => {},
    sleeps: 0,
    failUsage: false,
  }
  let current: SessionRateLimit[] = []
  on('store.get', (_$, e) => ({ value: w.store.get(e.key) }))
  on('store.set', (_$, e) => {
    w.store.set(e.key, e.value)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('session.usage', () => ({
    value: { startedAt: T0, context: {} as never, rateLimits: current.filter(l => Date.parse(l.resetsAt ?? '') > clock.now()) },
  }))
  on('process.run', async (_$, e) => {
    if (e.argv[0] === 'claude') {
      return { value: { exitCode: 0, stdout: JSON.stringify({ authMethod, apiProvider: 'firstParty' }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    await w.onSleep(++w.sleeps)
    await clock.advance(Number(e.argv[1]) * 1000)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('turn.step', async function* (_$, e) {
    w.sent.push(clock.now() - T0)
    current = replies[Math.min(w.sent.length, replies.length) - 1] ?? []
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

/** 画面の質問に答える人の代わり。undefined なら答えない。聞かれた質問を返す。 */
function person(on: On, answer: string | undefined): string[] {
  const questions: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, async (_$, e) => {
    const question = e.questions[0]!.question
    questions.push(question)
    if (answer === undefined) await new Promise(() => {})
    return { result: { answers: { [question]: answer } } } as never
  })
  return questions
}

const command = (args: string, kind: 'composer' | 'sdk' | 'scheduled-trigger' | 'peer') => ({
  command: 'gate',
  args,
  origin: { kind },
  presentation: { isFullscreen: false, columns: 80 },
})
const typed = (args: string) => command(args, 'composer')

describe('待機', () => {
  test('最初の1回は通し、閾値以上なら戻る時刻まで待って続ける', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)], [limit('five_hour', 3, T0 + 6 * SPAN)]])
    await request($)
    await request($)
    await request($)
    expect(w.sent[0]).toBe(0)
    expect(w.sent[1]! >= SPAN && w.sent[1]! < SPAN + 5000).toBe(true)
    expect(w.sent[2]).toBe(w.sent[1])
  })

  test('戻った後もまだ閾値以上なら、新しい時刻まで待ち直す', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)], [limit('five_hour', 85, T0 + 2 * SPAN)]])
    for (let i = 0; i < 3; i++) await request($)
    expect(w.sent[2]! >= 2 * SPAN).toBe(true)
  })

  test('会話の圧縮も待たせる', async ($, on) => {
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
  })

  test('止めることを選ぶと、送らずに返す。次に頼むとまた聞く', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)]])
    const questions = person(on, STOP)
    await request($)
    expect((await request($)).answer).toBe(STOPPED)
    expect((await request($)).answer).toBe(STOPPED)
    expect(w.sent.length).toBe(1)
    expect(questions.length).toBe(2)
  })

  for (const answer of [WAIT, 'あとで決める', undefined]) {
    test(`質問に「${answer ?? '（答えない）'}」なら、枠が戻ると続く`, async ($, on) => {
      const w = world(on, [[limit('five_hour', 92, T0 + SPAN)]])
      const questions = person(on, answer)
      await request($)
      await request($)
      expect(w.sent[1]! >= SPAN).toBe(true)
      expect(questions.length).toBe(1)
    })
  }

  test('サブエージェントには聞かずに待たせる', async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)]])
    const questions = person(on, STOP)
    await request($)
    await request($, { agentId: 'a1' })
    expect(w.sent[1]! >= SPAN).toBe(true)
    expect(questions.length).toBe(0)
  })

  test('閾値は設定で変えられる', { options: { fiveHourLimit: 95 } }, async ($, on) => {
    const w = world(on, [[limit('five_hour', 92, T0 + SPAN)]])
    await request($)
    await request($)
    expect(w.sent).toEqual([0, 0])
  })

  test('ほかのセッションに届いた値でも待つ', async ($, on) => {
    const w = world(on, [[limit('five_hour', 10, T0 + 5 * SPAN)]])
    w.store.set('readings', { five_hour: { percentUsed: 90, resetsAt: T0 + SPAN, at: T0 - 1 } })
    await request($)
    expect(w.sent[0]! >= SPAN).toBe(true)
  })

  test('共有ファイルが壊れていても動く', async ($, on) => {
    const w = world(on, [[limit('five_hour', 10, T0 + SPAN)]])
    w.store.set('readings', { five_hour: 'x', seven_day: { percentUsed: 99, resetsAt: T0 + SPAN, at: T0 + SPAN } })
    await request($)
    expect(w.sent).toEqual([0])
  })
})

describe('使用率が届かないとき', () => {
  test('設定した間隔で1回だけ通す', { options: { recheckMinutes: 5 } }, async ($, on) => {
    const w = world(on, [[]])
    for (let i = 0; i < 3; i++) await request($)
    expect(w.sent[1]! >= 300_000 && w.sent[1]! < 310_000).toBe(true)
    expect(w.sent[2]! >= 600_000 && w.sent[2]! < 620_000).toBe(true)
  })

  test('同時に待っていても、続けて通るのは1つだけ', { options: { recheckMinutes: 1 } }, async ($, on) => {
    const w = world(on, [[]])
    await request($)
    await Promise.all([request($), request($)])
    expect(w.sent).toHaveLength(3)
    expect(w.sent[2]! - w.sent[1]! >= 50_000).toBe(true)
  })

  test('API キーなら待たせない', async ($, on) => {
    const w = world(on, [[]], 'api_key')
    for (let i = 0; i < 3; i++) await request($)
    expect(w.sent).toEqual([0, 0, 0])
  })

  test('API キーなら、ほかのセッションの使用率でも待たせない', async ($, on) => {
    const w = world(on, [[]], 'api_key')
    w.store.set('readings', { five_hour: { percentUsed: 99, resetsAt: T0 + SPAN, at: T0 - 1 } })
    await request($)
    expect(w.sent).toEqual([0])
  })
})

describe('/gate', () => {
  const over = [[limit('five_hour', 92, T0 + SPAN)]]

  test('人が緩めると、待っているリクエストが続く', async ($, on) => {
    const w = world(on, over)
    await request($)
    w.onSleep = async n => {
      if (n === 3) await $.command.run(typed('relax 95'))
    }
    await request($)
    expect(w.sent[1]! < 60_000).toBe(true)
  })

  test('人の入力でなければ、緩和も解除も受け付けない', async ($, on) => {
    const w = world(on, over)
    await request($)
    const answers: string[] = []
    w.onSleep = async n => {
      if (n > 2) return
      for (const kind of ['sdk', 'scheduled-trigger', 'peer'] as const) {
        answers.push((await $.command.run(command(n === 1 ? 'relax 95' : 'release', kind))).text ?? '')
      }
    }
    await request($)
    expect(answers).toHaveLength(6)
    expect(answers.every(a => a.includes('Only a person'))).toBe(true)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('緩めた値は共有ファイルに書かない', async ($, on) => {
    const w = world(on, over)
    await request($)
    await $.command.run(typed('relax 95'))
    await request($)
    expect([...w.store.keys()]).toEqual(['readings'])
    expect(JSON.stringify(w.store.get('readings')).includes('95')).toBe(false)
  })

  test('解除すると枠が戻るまで通し、戻ると元の閾値で待つ', async ($, on) => {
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

  test('reset で元の閾値に戻る', async ($, on) => {
    const w = world(on, over)
    await request($)
    await $.command.run(typed('relax 95'))
    await $.command.run(typed('reset'))
    await request($)
    expect(w.sent[1]! >= SPAN).toBe(true)
  })

  test('状態と、使い方の間違いを答える', async ($, on) => {
    world(on, over)
    await request($)
    const text = async (args: string) => (await $.command.run(typed(args))).text ?? ''
    expect(await text('')).toMatch(/5-hour 92% \(threshold 80%\)\nWaiting: 5-hour usage has reached the threshold/)
    for (const bad of ['relax', 'relax abc', 'relax 0', 'relax 101']) expect(await text(bad)).toMatch(/from 1 to 100/)
    expect(await text('stop')).toMatch(/Usage:/)
  })
})
