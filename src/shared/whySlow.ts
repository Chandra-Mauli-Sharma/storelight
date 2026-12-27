import type { Engine, ServerProcess, SlowQuery } from './types'

const count = (n: number): string => Math.round(n).toLocaleString('en-US')
export const mean = (q: SlowQuery): number => q.ms / q.calls
export function duration(ms: number): string {
  if (ms < 1) return `${ms.toPrecision(2)} ms`
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`
  if (ms < 120_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 0)} s`
  return ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`
}

/** What the numbers alone say about a statement. */
export function hints(q: SlowQuery): string[] {
  const out: string[] = []
  const each = q.read / q.calls
  const per = q.read / Math.max(q.given, q.calls)
  if (!q.readsPages && each >= 1000 && per >= 100) out.push(`It reads about ${count(per)} rows for each row that it gives or changes. An index on the columns in WHERE or JOIN usually helps.`)
  if (q.readsPages && each >= 1000) out.push(`Each run looks at about ${count(each)} pages of data. An index on the columns in WHERE or JOIN may help.`)
  if (q.noIndex && !out.length && each >= 100) out.push('It runs without using an index.')
  if (q.calls >= 1000 && mean(q) < 5) out.push(`One run is quick, but there are ${count(q.calls)} of them. See if a program can ask for many rows at once, or keep the answer for a while.`)
  if (q.longest !== null && q.longest > 1000 && q.longest > mean(q) * 20) out.push(`The longest run took ${duration(q.longest)}, much more than usual. It may have waited for a lock, or some values may match many more rows.`)
  return out
}

/** What was seen on a server during a few seconds. */
export interface SlowFacts {
  engine: Engine
  /** Seconds between the two looks. */
  span: number
  /** Milliseconds that the smallest question took to be answered. */
  roundTrip: number
  processes: ServerProcess[]
  /** What was added between the two looks. Null when the server does not count its queries. */
  hot: SlowQuery[] | null
  /** Rows that were read from the start of a table to its end between the two looks. */
  scans: { schema: string; table: string; /** Null when only the rows are counted. */ times: number | null; rows: number }[]
  connections?: { used: number; most: number }
  /** Tables whose structure was changed, with the hours since then. */
  altered: { table: string; hours: number }[]
  /** Tables that changed a lot since the server last counted their rows. */
  stale: { schema: string; table: string; rows: number; changed: number; sql: string }[]
  /** Indexes that the server itself misses. */
  wanted: { table: string; columns: string[]; gain: number }[]
  /** What could not be looked at. */
  unseen: string[]
}
export type SlowKind = 'lock' | 'running' | 'crowd' | 'hot' | 'scan' | 'connections' | 'altered' | 'stale' | 'wanted' | 'open' | 'far'
export interface SlowCause {
  kind: SlowKind
  title: string
  detail: string
  /** The connection to look at or to stop. */
  process?: ServerProcess
  query?: SlowQuery
  /** SQL that would help, for a person to look at and run. */
  fix?: string
  table?: { schema: string; name: string }
  score: number
}
export interface SlowReport { at: number; span: number; roundTrip: number; busy: number | null; causes: SlowCause[]; unseen: string[] }

const CHANGES = /^\s*(?:alter|create\s+(?:unique\s+)?(?:clustered\s+|nonclustered\s+)?index|drop|truncate|reindex|vacuum|optimize|analyze|backup|restore|rename|dbcc|cluster|refresh)\b/i
const LONG = 5
const bare = (name: string): string => name.replace(/^.*\./, '').toLowerCase()
/** Whether a statement names a table, as a whole word. */
export function names(sql: string, table: string): boolean {
  return new RegExp(`(?<![\\p{L}\\p{N}_$])${bare(table).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_$])`, 'iu').test(sql)
}
/** The same statement with other values counts as the same. */
export const patternOf = (sql: string): string => sql.replace(/'(?:[^']|'')*'/g, '?').replace(/(?<![\p{L}\p{N}_$])\d+(?:\.\d+)?/gu, '?').replace(/\(\s*\?(?:\s*,\s*\?)*\s*\)/g, '(?)').replace(/\s+/g, ' ').trim()
export function ago(seconds: number): string {
  const of = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'}`
  if (seconds < 90) return of(Math.round(seconds), 'second')
  if (seconds < 5400) return of(Math.round(seconds / 60), 'minute')
  return seconds < 129_600 ? of(Math.round(seconds / 3600), 'hour') : of(Math.round(seconds / 86_400), 'day')
}
const whose = (p: ServerProcess): string => [p.user, p.app && `in ${p.app}`, p.from && `from ${p.from}`].filter(Boolean).join(' ')
const people = (n: number): string => (n === 1 ? 'one other connection waits' : `${n} other connections wait`)

/** Who holds what others wait for, with everyone who waits for them, also through someone else. */
export function holders(processes: ServerProcess[]): { process: ServerProcess; waiting: ServerProcess[] }[] {
  const waits = processes.filter((p) => p.blockedBy.length)
  const found: { process: ServerProcess; waiting: ServerProcess[] }[] = []
  for (const process of processes) {
    if (process.blockedBy.length) continue
    const held = new Set([process.id])
    for (let before = 0; before !== held.size;) { before = held.size; for (const w of waits) if (w.blockedBy.some((id) => held.has(id))) held.add(w.id) }
    if (held.size > 1) found.push({ process, waiting: waits.filter((w) => held.has(w.id)) })
  }
  return found.sort((a, b) => b.waiting.length - a.waiting.length)
}

/** The likely causes, the most likely first. */
export function causesOf(facts: SlowFacts): SlowReport {
  const { processes, hot, span } = facts
  const causes: SlowCause[] = []
  const held = holders(processes)
  for (const { process: p, waiting } of held) {
    const longest = Math.max(...waiting.map((w) => w.seconds))
    const why = p.state === 'running'
      ? CHANGES.test(p.sql) ? `It is changing a table or an index, which it began ${ago(p.seconds)} ago. The others go on when it is done.` : `Its query has been running for ${ago(p.seconds)}. The others go on when it ends.`
      : `It is doing nothing now. Its program began a transaction and has not saved or cancelled it, and has been silent for ${ago(p.seconds)}. The others wait until it does, or until the connection is closed.`
    causes.push({ kind: 'lock', title: `Connection ${p.id} holds a lock that ${people(waiting.length)} for`, detail: `${why} It belongs to ${whose(p) || 'an unknown program'}. The longest wait is ${ago(longest)}.`, process: p, score: 1000 + waiting.length })
  }
  // Two that wait for each other have no one at the start. The server ends one of them by itself.
  const waiting = processes.filter((p) => p.blockedBy.length)
  if (waiting.length && !held.length) causes.push({ kind: 'lock', title: `${waiting.length === 1 ? 'One connection waits' : `${waiting.length} connections wait`} for a lock`, detail: `Who holds it could not be told: ${[...new Set(waiting.flatMap((w) => w.blockedBy))].map((id) => `connection ${id}`).join(', ')}.`, process: waiting[0]!, score: 1000 })

  const running = processes.filter((p) => p.state === 'running' && !p.blockedBy.length && p.sql)
  const alike = [...Map.groupBy(running, (p) => patternOf(p.sql)).values()]
  const told = new Set(held.map((h) => h.process.id))
  for (const group of alike) {
    const p = group.toSorted((a, b) => b.seconds - a.seconds)[0]!
    if (group.length >= 4) causes.push({ kind: 'crowd', title: `${group.length} connections run the same query at once`, detail: `The oldest has been at it for ${ago(p.seconds)}. They compete for the same processor and disk. It often starts when the query gets slower, or when a program asks again without waiting for the first answer.`, process: p, score: 600 + group.length })
    else for (const one of group) {
      if (one.seconds < LONG || told.has(one.id)) continue
      const change = CHANGES.test(one.sql)
      causes.push({ kind: 'running', title: change ? `A table, an index or a backup has been worked on for ${ago(one.seconds)}` : `A query has been running for ${ago(one.seconds)}`, detail: `It belongs to ${whose(one) || 'an unknown program'}. ${change ? 'Such work reads or writes whole tables, and slows down everything beside it.' : 'It takes processor and disk time from everyone else.'}`, process: one, score: 400 + Math.min(99, one.seconds / 60) })
    }
  }

  // Milliseconds of work for each millisecond that passed: how many queries were at work on average.
  const busy = hot && span > 0 ? hot.reduce((sum, q) => sum + q.ms, 0) / (span * 1000) : null
  const total = hot?.reduce((sum, q) => sum + q.ms, 0) ?? 0
  for (const q of (hot ?? []).toSorted((a, b) => b.ms - a.ms).slice(0, 3)) {
    const load = q.ms / (span * 1000)
    if (load < 0.25 || q.ms < total * 0.2) continue
    const said = hints(q)
    causes.push({ kind: 'hot', title: `One query took ${Math.round((q.ms / total) * 100)}% of the time of all queries just now`, detail: [`It ran ${q.calls === 1 ? 'once' : `${count(q.calls)} times`} in ${ago(span)}, ${duration(q.ms / q.calls)} each.`, ...said].join(' '), query: q, score: 300 + Math.min(150, load * 40) })
  }

  const active = [...running.map((p) => p.sql), ...processes.filter((p) => p.blockedBy.length).map((p) => p.sql), ...(hot ?? []).filter((q) => q.ms >= total * 0.1).map((q) => q.sql)]
  const used = (table: string): boolean => active.some((sql) => names(sql, table))
  for (const s of facts.scans.toSorted((a, b) => b.rows - a.rows).slice(0, 3)) {
    if (s.rows / Math.max(1, span) < 20_000 || s.rows / Math.max(1, s.times ?? 1) < 5000) continue
    const query = (hot ?? []).find((q) => names(q.sql, s.table))
    causes.push({ kind: 'scan', title: `${s.table} is read from start to end`, detail: `${s.times === null ? '' : `That happened ${s.times === 1 ? 'once' : `${count(s.times)} times`} in ${ago(span)}. `}In all, ${count(s.rows)} rows were read in ${ago(span)} without an index. An index on the columns that the query looks for would let the server go straight to them.`, table: { schema: s.schema, name: s.table }, ...(query ? { query } : {}), score: 250 + Math.min(100, s.rows / Math.max(1, span) / 100_000) })
  }
  const c = facts.connections
  if (c && c.most > 0 && c.used >= c.most * 0.85) causes.push({ kind: 'connections', title: `${count(c.used)} of ${count(c.most)} connections are taken`, detail: c.used >= c.most * 0.97 ? 'New programs are turned away or have to wait. Look for a program that opens connections and never closes them.' : 'When all are taken, new programs are turned away. Look for a program that opens connections and never closes them.', score: c.used >= c.most * 0.97 ? 700 : 200 })
  for (const w of facts.wanted.filter((one) => used(one.table)).slice(0, 3)) causes.push({ kind: 'wanted', title: `The server misses an index on ${bare(w.table)}`, detail: `It would use one on ${w.columns.join(', ')}, and expects queries to cost ${Math.round(w.gain)}% less with it.`, score: 280 + w.gain / 10 })
  for (const t of facts.stale.filter((one) => used(one.table)).slice(0, 3)) causes.push({ kind: 'stale', title: `The server has old numbers about ${t.table}`, detail: `${count(t.changed)} rows were changed since it last counted them, and it has about ${count(t.rows)}. With old numbers it can choose a slow way to run a query.`, table: { schema: t.schema, name: t.table }, fix: t.sql, score: 180 })
  for (const t of facts.altered.filter((one) => used(one.table)).toSorted((a, b) => a.hours - b.hours).slice(0, 3)) causes.push({ kind: 'altered', title: `${bare(t.table)} was changed ${t.hours * 60 < 1 ? 'less than a minute' : ago(t.hours * 3600)} ago`, detail: 'It was created, or its columns or indexes were changed, and queries that are busy now use it. If the trouble began then, look at what was changed, such as an index that was removed.', score: 150 })
  for (const p of processes) {
    if (p.state !== 'transaction' || p.seconds < 60 || told.has(p.id)) continue
    causes.push({ kind: 'open', title: `Connection ${p.id} has had a transaction open for ${ago(p.seconds)}, and does nothing`, detail: `No one waits for it yet. It keeps its locks, and keeps the server from cleaning up old rows. It belongs to ${whose(p) || 'an unknown program'}.`, process: p, score: 100 + Math.min(40, p.seconds / 600) })
  }
  if (facts.roundTrip >= 100) causes.push({ kind: 'far', title: `Each question takes ${Math.round(facts.roundTrip)} ms to get there and back`, detail: 'That is the way to the server, before it does any work. A program that asks many small questions one after the other gets slow by this alone.', score: 120 + Math.min(200, facts.roundTrip / 10) })
  return { at: Date.now(), span, roundTrip: facts.roundTrip, busy, causes: causes.toSorted((a, b) => b.score - a.score).slice(0, 12), unseen: facts.unseen }
}
export function reportText(r: SlowReport): string {
  return r.causes.length ? r.causes.map((c, i) => `${i + 1}. ${c.title}. ${c.detail}${c.fix ? `\n   ${c.fix}` : ''}`).join('\n') : 'Nothing on the server stands out.'
}
