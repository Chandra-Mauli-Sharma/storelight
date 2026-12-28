/** What AI tools did in a time, as a list that can be handed to someone else. */
import { judge, tokenize } from './sql'
import { isSql, type Cell, type Engine, type HistoryEntry, type ResultColumn } from './types'

export type ReportWhat = 'all' | 'changes' | 'stopped'
export interface ReportChoice {
  /** The start of the time, or 0 for everything that is kept. */
  from: number
  connection: string
  what: ReportWhat
  /** Whether what was written in the statements goes along, such as names and numbers. */
  values: boolean
}
export type EngineOf = (connectionId: string) => Engine | undefined

/** A statement that changes something, whether or not it was allowed. */
export const isChange = (h: HistoryEntry, engine: Engine | undefined): boolean => {
  if (h.decision) return true
  if (h.sql.startsWith('-- ')) return false
  return !['read', 'transaction', 'session'].includes(judge(h.sql, engine ?? 'mysql').effect)
}

export function chosen(all: HistoryEntry[], choice: ReportChoice, engineOf: EngineOf): HistoryEntry[] {
  return all.filter((h) => h.at >= choice.from && (!choice.connection || h.connectionId === choice.connection)
    && (choice.what === 'all' || (choice.what === 'changes' ? isChange(h, engineOf(h.connectionId)) && h.ok : !h.ok)))
}

/** The statement with a question mark for each value. */
export function withoutValues(sql: string, engine: Engine | undefined): string {
  if (engine && !isSql(engine) && engine !== 'cassandra' && engine !== 'dynamo' && engine !== 'cosmos' && engine !== 'influx' && engine !== 'neo4j') {
    // The words of a Redis command are values without quotes.
    if (engine === 'redis') return `${/^\S+/.exec(sql.trim())?.[0] ?? ''} …`
    return sql.replace(/"(?:[^"\\]|\\.)*"(?!\s*:)|'(?:[^'\\]|\\.)*'(?!\s*:)/g, '?').replace(/(?<![\w$.])-?\d[\d.]*(?![\w$])/g, '?')
  }
  let out = ''
  let at = 0
  const plain = (text: string): string => text.replace(/(?<![\p{L}\p{N}_$@#])\d[\p{L}\p{N}_.]*/gu, '?')
  for (const t of tokenize(sql, engine ?? 'mysql')) {
    if (t.kind !== 'string' && t.kind !== 'comment' && t.kind !== 'hint' && t.kind !== 'ident') continue
    out += plain(sql.slice(at, t.start))
    out += t.kind === 'string' ? '?' : t.kind === 'ident' ? t.text : t.text.startsWith('-- Searched') ? t.text.replace(/ for .*$/s, ' for ?') : ''
    at = t.end
  }
  return (out + plain(sql.slice(at))).trim()
}

export function outcomeOf(h: HistoryEntry): string {
  if (h.decision === 'declined') return 'Declined'
  if (!h.ok) return 'Failed or refused'
  const by = h.decision === 'approved' ? 'Approved' : h.decision === 'trusted' ? 'Allowed for a while' : 'Done'
  return h.undo === 'done' || h.undone ? `${by}, then undone` : by
}

const HEAD = ['Time', 'AI tool', 'Connection', 'Database', 'Outcome', 'Rows', 'Statement']
const EXTRA = ['Its reason', 'Message']
/** Times are local, and written the same way everywhere. */
const timeText = (at: number): string => { const d = new Date(at); const two = (n: number): string => String(n).padStart(2, '0'); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}` }

export function reportTable(entries: HistoryEntry[], values: boolean, engineOf: EngineOf): { columns: ResultColumn[]; rows: Cell[][] } {
  const names = values ? [...HEAD, ...EXTRA] : HEAD
  return {
    columns: names.map((name) => ({ name, type: name === 'Rows' ? 'bigint' : name === 'Time' ? 'datetime' : 'text', kind: name === 'Rows' ? 'number' : name === 'Time' ? 'temporal' : 'text' })),
    rows: entries.map((h) => [
      timeText(h.at), h.source ?? '', h.connectionName, h.database, outcomeOf(h), h.rows === null ? null : String(h.rows), values ? h.sql : withoutValues(h.sql, engineOf(h.connectionId)),
      ...(values ? [h.reason ?? null, h.error ?? null] : []),
    ]),
  }
}

export interface ReportCounts { reads: number; changes: number; declined: number; failed: number; undone: number; tools: string[] }
export function countUp(entries: HistoryEntry[], engineOf: EngineOf): ReportCounts {
  const counts: ReportCounts = { reads: 0, changes: 0, declined: 0, failed: 0, undone: 0, tools: [...new Set(entries.map((h) => h.source ?? ''))].sort() }
  for (const h of entries) {
    if (h.decision === 'declined') counts.declined++
    else if (!h.ok) counts.failed++
    else if (isChange(h, engineOf(h.connectionId))) { counts.changes++; if (h.undone || h.undo === 'done') counts.undone++ }
    else counts.reads++
  }
  return counts
}
const some = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
export const countText = (c: ReportCounts): string => [
  some(c.changes, 'change', 'changes') + (c.undone ? ` (${c.undone.toLocaleString('en-US')} undone)` : ''), some(c.declined, 'declined by you', 'declined by you'), some(c.failed, 'failed or refused', 'failed or refused'), some(c.reads, 'read', 'reads'),
].join(', ')

export function reportMarkdown(entries: HistoryEntry[], values: boolean, engineOf: EngineOf, title: string): string {
  const { columns, rows } = reportTable(entries, values, engineOf)
  const counts = countUp(entries, engineOf)
  const cell = (c: Cell, name: string): string => {
    const text = (typeof c === 'string' ? c : '').replace(/\s+/g, ' ').trim()
    if (!text) return ''
    // A cell ends at a bar, also inside of code.
    if (name !== 'Statement') return text.replace(/([\\`*_<>[\]|])/g, '\\$1')
    const ticks = '`'.repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((t) => t.length)) + 1)
    return `${ticks}${ticks.length > 1 ? ' ' : ''}${text.replaceAll('|', '\\|')}${ticks.length > 1 ? ' ' : ''}${ticks}`
  }
  return [
    `# ${title}`, '', `${countText(counts).replace('declined by you', 'declined')}.`, ...(counts.tools.length ? ['', `AI tools: ${counts.tools.map((t) => cell(t, '')).join(', ')}.`] : []),
    ...(values ? [] : ['', 'Values in the statements were left out.']), '',
    `| ${columns.map((c) => c.name).join(' | ')} |`, `|${columns.map((c) => (c.name === 'Rows' ? '---:' : '---')).join('|')}|`,
    ...rows.map((r) => `| ${r.map((c, i) => cell(c, columns[i]!.name)).join(' | ')} |`), '',
  ].join('\n')
}
