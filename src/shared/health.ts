/** How a server was doing over time: what is measured, how it is kept small, and what is worth pointing out. */
import type { Engine } from './types'

/** One look at a server. Null for what this kind of server or this account cannot tell. */
export interface Look {
  at: number
  /** Milliseconds that the smallest question took to be answered. */
  ping: number
  connections: number | null
  running: number | null
  waiting: number | null
  /** Bytes on the disk. Only some of the looks have it, because it takes long to count. */
  size: number | null
  /** Counted by the server since it started, so only the difference between two looks says something. */
  queries: number | null
  hits: number | null
  reads: number | null
}
/** What is kept: one minute, or several put together. */
export interface Point {
  at: number
  /** Minutes in it with an answer, and without one. */
  up: number
  down: number
  ping: number | null
  connections: number | null
  running: number | null
  waiting: number | null
  size: number | null
  /** Queries in a second. */
  rate: number | null
  /** The part of the reads that came from memory, from 0 to 1. */
  cached: number | null
}
export interface Health {
  connectionId: string
  /** Null while it is not being watched. */
  since: number | null
  /** The most connections that the server takes. */
  most: number | null
  points: Point[]
  problem?: string
}
export const WATCHED = new Set<Engine>(['mysql', 'postgres', 'mssql', 'oracle'])
export const canWatchHealth = (engine: Engine | undefined): boolean => engine !== undefined && WATCHED.has(engine)

export const EVERY = 60_000
const HOUR = 3_600_000
const DAY = 24 * HOUR
export const KEEP_DAYS = 90
/** Older points are put together, because nobody looks at one minute of last month. */
const STEPS: { older: number; size: number }[] = [{ older: 7 * DAY, size: HOUR }, { older: DAY, size: 10 * EVERY }]

/** The difference to the look before. A server that started again counts from the beginning. */
export function pointFrom(look: Look, before: Look | null): Point {
  const span = before ? (look.at - before.at) / 1000 : 0
  const added = (key: 'queries' | 'hits' | 'reads'): number | null => {
    const [now, then] = [look[key], before?.[key] ?? null]
    return now === null || then === null || now < then ? null : now - then
  }
  // After a pause, such as a sleeping computer, the difference says nothing about this minute.
  const near = span > 0 && span < 5 * EVERY / 1000
  const [queries, hits, reads] = near ? [added('queries'), added('hits'), added('reads')] : [null, null, null]
  return {
    at: look.at, up: 1, down: 0, ping: look.ping, connections: look.connections, running: look.running, waiting: look.waiting, size: look.size,
    rate: queries === null ? null : queries / span, cached: hits === null || reads === null || hits + reads < 1 ? null : hits / (hits + reads),
  }
}
export const silent = (at: number): Point => ({ at, up: 0, down: 1, ping: null, connections: null, running: null, waiting: null, size: null, rate: null, cached: null })

function together(points: Point[], at: number): Point {
  const up = points.reduce((s, p) => s + p.up, 0)
  const mean = (key: 'ping' | 'connections' | 'running' | 'rate' | 'cached'): number | null => {
    const with_ = points.filter((p) => p[key] !== null)
    const weight = with_.reduce((s, p) => s + p.up, 0)
    return weight ? with_.reduce((s, p) => s + p[key]! * p.up, 0) / weight : null
  }
  // A short wait would vanish in an average.
  const waits = points.flatMap((p) => (p.waiting === null ? [] : [p.waiting]))
  return {
    at, up, down: points.reduce((s, p) => s + p.down, 0), ping: mean('ping'), connections: mean('connections'), running: mean('running'), rate: mean('rate'), cached: mean('cached'),
    waiting: waits.length ? Math.max(...waits) : null, size: points.findLast((p) => p.size !== null)?.size ?? null,
  }
}
/** Puts the points of each step into one. */
export function gather(points: Point[], size: number): Point[] {
  const groups = new Map<number, Point[]>()
  for (const p of points) { const at = Math.floor(p.at / size) * size; const g = groups.get(at); if (g) g.push(p); else groups.set(at, [p]) }
  return [...groups].map(([at, g]) => (g.length === 1 ? g[0]! : together(g, at)))
}
/** Makes old points coarser and drops the oldest. */
export function shrink(points: Point[], now: number): Point[] {
  const out: Point[] = []
  let rest = points.filter((p) => p.at >= Math.floor((now - KEEP_DAYS * DAY) / HOUR) * HOUR)
  for (const { older, size } of STEPS) {
    // Cut between two steps, so that a step is never put together in halves.
    const edge = Math.floor((now - older) / size) * size
    out.push(...gather(rest.filter((p) => p.at < edge), size))
    rest = rest.filter((p) => p.at >= edge)
  }
  return [...out, ...rest]
}

export type Span = 'hour' | 'day' | 'week' | 'month' | 'all'
export const SPANS: Record<Span, { name: string; ms: number; step: number }> = {
  hour: { name: 'Hour', ms: HOUR, step: EVERY }, day: { name: 'Day', ms: DAY, step: 10 * EVERY }, week: { name: 'Week', ms: 7 * DAY, step: HOUR }, month: { name: '30 days', ms: 30 * DAY, step: 6 * HOUR }, all: { name: '90 days', ms: KEEP_DAYS * DAY, step: DAY },
}

export interface Notice { level: 'bad' | 'warn'; text: string }
const middle = (values: number[]): number => { const s = [...values].sort((a, b) => a - b); return s.length ? s[s.length >> 1]! : 0 }
const minutes = (n: number): string => (n < 60 ? `${n} ${n === 1 ? 'minute' : 'minutes'}` : `${(n / 60).toFixed(n < 600 ? 1 : 0).replace(/\.0$/, '')} hours`)
export const bytes = (n: number): string => { let u = 0; while (n >= 1024 && u < 5) { n /= 1024; u++ } return `${u && n < 100 ? n.toFixed(1) : Math.round(n)} ${['B', 'KB', 'MB', 'GB', 'TB', 'PB'][u]}` }

/** What a person should see without reading the lines. */
export function noticesOf(points: Point[], most: number | null): Notice[] {
  const out: Notice[] = []
  const down = points.reduce((s, p) => s + p.down, 0)
  if (down) out.push({ level: 'bad', text: `It did not answer for ${minutes(down)}.` })
  const peak = Math.max(0, ...points.map((p) => p.connections ?? 0))
  if (most && peak >= most * 0.8) out.push({ level: peak >= most * 0.95 ? 'bad' : 'warn', text: `Up to ${Math.round(peak)} of its ${most} connections were in use. At the limit, new ones are refused.` })
  const waited = points.filter((p) => (p.waiting ?? 0) > 0)
  if (waited.length) out.push({ level: 'warn', text: `Queries waited for locks, up to ${Math.max(...waited.map((p) => p.waiting!))} at a time.` })
  const sizes = points.filter((p) => p.size !== null)
  const [first, last] = [sizes[0], sizes.at(-1)]
  if (first && last) {
    const [grown, days] = [last.size! - first.size!, (last.at - first.at) / DAY]
    if (days >= 1 && grown > first.size! * 0.02 * days && grown > 100 * 1024 ** 2) out.push({ level: 'warn', text: `It grew by ${bytes(grown)} in ${days < 1.5 ? 'a day' : `${Math.round(days)} days`}, to ${bytes(last.size!)}.` })
  }
  // The last part against the usual, and only when there is enough of both.
  const pings = points.flatMap((p) => (p.ping === null ? [] : [p.ping]))
  const recent = pings.slice(-Math.max(3, Math.floor(pings.length / 10)))
  const usual = middle(pings.slice(0, -recent.length))
  if (pings.length >= 20 && middle(recent) > usual * 3 && middle(recent) - usual > 20) out.push({ level: 'warn', text: `It answers slower than usual: ${Math.round(middle(recent))} ms now, and ${Math.round(usual)} ms before.` })
  return out
}
