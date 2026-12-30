// 画面に出す文。

import type { Decision, Limits, Readings } from '../core/decide.ts'

const NAMES: Record<string, string> = { five_hour: '5時間枠', seven_day: '週の枠' }

const nameOf = (kind: string): string => NAMES[kind] ?? kind

export function timeText(ms: number): string {
  const d = new Date(ms)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${two(d.getHours())}:${two(d.getMinutes())}`
}

export function usageText(readings: Readings, limits: Limits, now: number): string {
  const live = Object.entries(readings).filter(([, r]) => r.resetsAt > now)
  if (live.length === 0) return '使用率はまだ届いていません'
  return live
    .map(([kind, r]) => {
      const limit = limits[kind]
      return `${nameOf(kind)} ${Math.round(r.percentUsed)}%（${limit === undefined ? '解除中' : `閾値 ${limit}%`}）`
    })
    .join('、')
}

export function waitText(decision: Decision): string {
  if (decision.kind === 'pass') return ''
  if (decision.reason === 'missing') return `使用率が届かないため待機中。${timeText(decision.until)} に1回通して確かめます`
  return `${decision.over.map(nameOf).join('と')}が閾値に達したため待機中。${timeText(decision.until)} に戻ります`
}

export const WAIT = '枠が戻るまで待つ'
export const STOP = '止めて入力に戻る'
export const STOPPED = 'quota-gate がリクエストを送らずに止めました。続けるときは「続けて」と入力してください。'

export function askText(decision: Decision): string {
  if (decision.kind === 'pass') return ''
  if (decision.reason === 'missing') return `使用率が届いていません。${timeText(decision.until)} に確かめ直します。どうしますか？`
  return `${decision.over.map(nameOf).join('と')}が閾値に達しました。${timeText(decision.until)} に戻ります。どうしますか？`
}
