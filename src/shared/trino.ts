/** Trino, which reads many databases and files through one server. Each catalog of it is shown as a database. */
import type { PlanNode } from './plan'
import { tokenize } from './sql'
import type { ColumnKind } from './types'

export function trinoKind(type: string): ColumnKind {
  if (/^(?:tinyint|smallint|integer|int|bigint|real|double|decimal|number)\b/i.test(type)) return 'number'
  if (/^(?:varchar|char)\b/i.test(type)) return 'text'
  if (/^varbinary\b/i.test(type)) return 'binary'
  if (/^boolean\b/i.test(type)) return 'boolean'
  if (/^(?:date|time|timestamp)\b/i.test(type)) return 'temporal'
  if (/^(?:json|array|map|row|variant)\b/i.test(type)) return 'json'
  return 'other'
}

/** A type as the server describes it, part by part. */
export interface TrinoType { rawType: string; arguments?: { kind: string; value: unknown }[] }
/** What a value looks like as JSON. A row comes as a list, so its names are put back. */
export function trinoValue(value: unknown, type: TrinoType | undefined): unknown {
  if (value === null || !type) return value
  const args = type.arguments ?? []
  const inner = (i: number): TrinoType | undefined => args[i]?.kind === 'TYPE' ? args[i].value as TrinoType : undefined
  if (type.rawType === 'array' && Array.isArray(value)) return value.map((v) => trinoValue(v, inner(0)))
  if (type.rawType === 'map' && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trinoValue(v, inner(1))]))
  if (type.rawType === 'row' && Array.isArray(value)) {
    const fields = args.map((a) => a.value as { fieldName?: { name: string } | null; typeSignature?: TrinoType })
    const parts = value.map((v, i) => trinoValue(v, fields[i]?.typeSignature))
    return fields.length === value.length && fields.every((f) => f.fieldName) ? Object.fromEntries(fields.map((f, i) => [f.fieldName!.name, parts[i]])) : parts
  }
  return value
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
export const trinoText = (text: string): string => `'${text.replaceAll("'", "''")}'`
export function trinoLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'NULL'
  if (kind === 'number') {
    const v = value.trim()
    if (NUMBER.test(v)) return v
    if (/^nan$/i.test(v)) return 'nan()'
    if (/^[+-]?inf(?:inity)?$/i.test(v)) return `${v[0] === '-' ? '-' : ''}infinity()`
    throw new Error(`"${value}" is not a number.`)
  }
  if (kind === 'boolean' && /^(?:true|false|0|1)$/i.test(value.trim())) return /^(?:true|1)$/i.test(value.trim()) ? 'TRUE' : 'FALSE'
  if (kind === 'binary') {
    if (!/^0x(?:[0-9a-f]{2})*$/i.test(value)) throw new Error('Binary values must be written as 0x followed by pairs of hex digits.')
    return `X'${value.slice(2)}'`
  }
  return trinoText(value)
}
/** Text is never read as a date or anything else here, so its type is said with it. */
export function trinoTyped(value: string | null, type: string): string {
  const kind = trinoKind(type)
  if (value === null) return 'NULL'
  if (/^json\b/i.test(type)) return `json_parse(${trinoText(value)})`
  if (kind === 'json') return `CAST(json_parse(${trinoText(value)}) AS ${type})`
  if (kind === 'temporal' || kind === 'other') return /^unknown$/i.test(type) ? trinoText(value) : `CAST(${trinoText(value)} AS ${type})`
  return trinoLiteral(value, kind)
}
/** A value as the text that people see. */
export function trinoAsText(name: string, type: string): string {
  if (/^json\b/i.test(type)) return `json_format(${name})`
  if (/^(?:array|map|row)\b/i.test(type)) return `json_format(CAST(${name} AS json))`
  if (/^varbinary\b/i.test(type)) return `('0x' || lower(to_hex(${name})))`
  return `CAST(${name} AS varchar)`
}

/** Hands text to another database as it is, or calls other servers. */
const OUT = /^(?:query|raw_query|procedure|execute|http_\w+|ai_\w+)$/i
export function trinoOutside(sql: string): string | null {
  const tokens = tokenize(sql, 'trino').filter((t) => t.kind !== 'comment')
  const at = tokens.findIndex((t, i) => (t.kind === 'word' || t.kind === 'ident') && tokens[i + 1]?.text === '(' && OUT.test(t.text.replace(/^"|"$/g, '')))
  return at < 0 ? null : `${tokens[at]!.text} hands text to another server, which can do more than this query.`
}

interface TrinoNode { id?: string; name?: string; descriptor?: Record<string, string>; details?: string[]; estimates?: { outputRowCount?: number | string; cpuCost?: number | string }[]; children?: TrinoNode[] }
/** The plan comes in fragments, each for some of the servers, that name one another. */
export function trinoPlan(text: string): PlanNode[] {
  const all = JSON.parse(text) as Record<string, TrinoNode> | TrinoNode
  const fragments = ('children' in all ? { 0: all } : all) as Record<string, TrinoNode>
  const number = (v: number | string | undefined): number | null => (v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)))
  const words = (name: string): string => name.replace(/([a-z])([A-Z])/g, (_all, a: string, b: string) => `${a} ${b.toLowerCase()}`)
  const read = (node: TrinoNode, seen: string[]): PlanNode[] => {
    const about = node.descriptor ?? {}
    const from = [...(about['sourceFragmentIds'] ?? '').matchAll(/\d+/g)].map((m) => m[0]).filter((id) => fragments[id] && !seen.includes(id))
    const children = [...(node.children ?? []).flatMap((c) => read(c, seen)), ...from.flatMap((id) => read(fragments[id]!, [...seen, id]))]
    // These only pass rows on, from one server or thread to another.
    if (/^(?:Remote(?:Source|Merge)|LocalExchange|LocalMerge)$/.test(node.name ?? '') && children.length) return children
    const table = about['table']?.replace(/^([^:]+):([^: ]+):([^: ]+).*$/, '$2.$3')
    const facts = Object.entries(about).filter(([k, v]) => k !== 'table' && k !== 'sourceFragmentIds' && v && v !== '[]').map(([k, v]) => (/^(?:criteria|filterPredicate|keys|orderBy|count|type)$/.test(k) ? v : `${words(k)} ${v}`))
    const guess = node.estimates?.at(0)
    return [{
      title: `${words(node.name ?? 'Step')}${table ? ` of ${table}` : ''}`, detail: [...facts, ...(node.details ?? [])].join('. ').slice(0, 600),
      estimatedRows: number(guess?.outputRowCount), actualRows: null, ms: null, cost: null,
      fullScan: /^(?:TableScan|ScanFilter|ScanProject|ScanFilterProject)$/.test(node.name ?? '') && !about['filterPredicate'],
      advice: 'It reads the whole table. A filter on a column that the table is divided by reads only a part.', children,
    }]
  }
  return fragments['0'] ? read(fragments['0'], ['0']) : []
}
