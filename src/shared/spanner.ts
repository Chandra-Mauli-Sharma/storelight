import { bigqueryKind, bigqueryLiteral, bigqueryTyped } from './bigquery'
import type { PlanNode } from './plan'
import type { ColumnKind } from './types'

/** Where Google answers. Any other host is the emulator, which needs no sign-in. */
export const SPANNER_HOST = 'spanner.googleapis.com'

/** What a connection to Spanner needs besides its host. */
export interface SpannerOptions {
  /** Empty means the project of the key file. */
  project?: string
  instance?: string
  /** The key file of a service account. Empty means the sign-in of the gcloud tool. */
  key?: string
}
const CHECKS: Record<keyof SpannerOptions, (value: string) => string | null> = {
  project: (v) => (/^(?:[a-z\d.-]+:)?[a-z][a-z\d-]{1,62}$/.test(v) ? null : `"${v}" is not the ID of a Google Cloud project. It has small letters, digits and hyphens, such as my-shop-123456.`),
  instance: (v) => (/^[a-z][a-z\d-]{0,62}[a-z\d]$/.test(v) ? null : `"${v}" is not the ID of an instance. It has small letters, digits and hyphens.`),
  key: (v) => (/^(?:\/|~\/|[a-z]:[\\/])/i.test(v) ? null : 'Give the full path of the key file, starting with / or ~/.'),
}
export function spannerOptions(text: string): SpannerOptions {
  const out: SpannerOptions = {}
  for (const [name, raw] of new URLSearchParams(text)) {
    if (!(name in CHECKS)) throw new Error(`${name} is not a setting of a Spanner connection. There are ${Object.keys(CHECKS).join(', ')}.`)
    const value = raw.trim()
    if (!value) continue
    const wrong = CHECKS[name as keyof SpannerOptions](value)
    if (wrong) throw new Error(wrong)
    out[name as keyof SpannerOptions] = value
  }
  return out
}
export const writeSpannerOptions = (options: SpannerOptions): string => new URLSearchParams(Object.entries(options).filter((e): e is [string, string] => Boolean(e[1]))).toString()

/** A type as the server describes it with a result. */
export interface SpannerType { code: string; typeAnnotation?: string; arrayElementType?: SpannerType; structType?: { fields?: { name?: string; type: SpannerType }[] } }
export function spannerType(type: SpannerType): string {
  if (type.code === 'ARRAY') return `ARRAY<${spannerType(type.arrayElementType!)}>`
  if (type.code === 'STRUCT') return `STRUCT<${(type.structType?.fields ?? []).map((f) => `${f.name ? `${f.name} ` : ''}${spannerType(f.type)}`).join(', ')}>`
  return type.code
}
export const spannerKind = (type: string): ColumnKind => bigqueryKind(type)

const plainValue = (type: SpannerType, value: unknown): string => {
  if (type.code === 'BYTES' || type.code === 'PROTO') return `0x${[...atob(String(value))].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}`
  return String(value)
}
/** A value inside a list or a record, as JSON. Long whole numbers keep all of their digits. */
function asJson(type: SpannerType, value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (type.code === 'ARRAY') return `[${(value as unknown[]).map((v) => asJson(type.arrayElementType!, v)).join(', ')}]`
  if (type.code === 'STRUCT') return `{${(type.structType?.fields ?? []).map((f, i) => `${JSON.stringify(f.name ?? '')}: ${asJson(f.type, (value as unknown[])[i])}`).join(', ')}}`
  const text = plainValue(type, value)
  if (type.code === 'JSON' || type.code === 'BOOL') return text
  return bigqueryKind(type.code) === 'number' && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text) ? text : JSON.stringify(text)
}
export function spannerCell(type: SpannerType, value: unknown): string | null {
  if (value === null || value === undefined) return null
  return type.code === 'ARRAY' || type.code === 'STRUCT' ? asJson(type, value) : plainValue(type, value)
}

/** A type without the sizes, which only a column has. */
const bare = (type: string): string => type.replace(/\(\s*(?:\d+|0x[\da-f]+|max)\s*\)/gi, '')
export function spannerTyped(value: string | null, type: string): string {
  if (value !== null && /^UUID$/i.test(type)) return `CAST(${bigqueryLiteral(value, 'text')} AS UUID)`
  return bigqueryTyped(value, bare(type))
}

/** Spanner keeps the tables of a schema with a name under both names, as schema.table. No name of its own can hold a dot. */
export const spannerName = (name: string): string => name.split('.').map((part) => `\`${part.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``).join('.')

/** One step of a plan. Those that only work out a value are left out. */
export interface SpannerNode {
  index?: number; kind?: string; displayName?: string; childLinks?: { childIndex?: number; type?: string }[]
  shortRepresentation?: { description?: string }; metadata?: Record<string, unknown>; executionStats?: { rows?: { total?: string }; latency?: { total?: string; unit?: string } }
}
export function spannerPlan(nodes: SpannerNode[]): PlanNode[] {
  const at = new Map(nodes.map((n) => [n.index ?? 0, n]))
  const seen = new Set<number>()
  const read = (n: SpannerNode): PlanNode[] => {
    if (seen.has(n.index ?? 0)) return []
    seen.add(n.index ?? 0)
    const children = (n.childLinks ?? []).flatMap((c) => { const child = at.get(c.childIndex ?? 0); return child ? [{ child, type: c.type ?? '' }] : [] })
    const about = n.metadata ?? {}
    const { rows, latency } = n.executionStats ?? {}
    const factor = latency?.unit === 'secs' ? 1000 : latency?.unit === 'usecs' ? 0.001 : 1
    const words = children.filter((c) => c.child.kind === 'SCALAR' && /condition|predicate|key/i.test(c.type)).map((c) => c.child.shortRepresentation?.description ?? '').filter(Boolean)
    const target = about['scan_target']
    return [{
      title: `${[about['call_type'], about['iterator_type'], n.displayName].filter(Boolean).join(' ')}${typeof target === 'string' ? ` of ${target}` : ''}`,
      detail: words.join('. '), estimatedRows: null, actualRows: rows?.total === undefined ? null : Number(rows.total), ms: latency?.total === undefined ? null : Number(latency.total) * factor, cost: null,
      fullScan: String(about['Full scan']) === 'true', children: children.filter((c) => c.child.kind !== 'SCALAR').flatMap((c) => read(c.child)),
    }]
  }
  return nodes.length ? read(nodes[0]!) : []
}
