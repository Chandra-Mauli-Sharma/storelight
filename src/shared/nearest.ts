/** Rows whose vector is near to another one, which is how texts and pictures are found by what they mean. */
import { nearQdrant } from './qdrant'
import { keySql, whereSql } from './rows'
import { literal, qualified, quoteIdent } from './sql'
import type { BrowseRequest, Engine, TableColumn, TableDetail } from './types'

export type VectorEngine = 'postgres' | 'duckdb' | 'qdrant'
export const MOST_NEAR = 200

export interface VectorColumn {
  name: string
  type: string
  /** How many numbers each row has, or null when the column does not say. */
  size: number | null
}
const TYPES: Record<VectorEngine, RegExp> = {
  postgres: /^(?:"?[\w$]+"?\.)?(vector|halfvec)(?:\((\d+)\))?$/i,
  duckdb: /^(FLOAT|DOUBLE)\[(\d+)\]$/i,
  qdrant: /^(vector)\((\d+)\)$/,
}
export function vectorColumns(columns: TableColumn[], engine: Engine | undefined): VectorColumn[] {
  if (engine !== 'postgres' && engine !== 'duckdb' && engine !== 'qdrant') return []
  return columns.flatMap((c) => { const m = TYPES[engine].exec(c.type); return m ? [{ name: c.name, type: c.type, size: m[2] ? Number(m[2]) : null }] : [] })
}

export type Measure = 'cosine' | 'euclidean' | 'product'
export const MEASURES: Record<Measure, string> = { cosine: 'Direction (cosine), the usual one for texts', euclidean: 'Distance (L2)', product: 'Inner product' }
const OPERATOR: Record<Measure, string> = { cosine: '<=>', euclidean: '<->', product: '<#>' }
const FUNCTION: Record<Measure, string> = { cosine: 'array_cosine_distance', euclidean: 'array_distance', product: 'array_negative_inner_product' }
const CLASS: Record<Measure, string> = { cosine: 'cosine', euclidean: 'l2', product: 'ip' }

export type Near = { vector: number[] } | { row: Record<string, string> }

export function vectorProblem(vector: unknown, column: VectorColumn): string | null {
  if (!Array.isArray(vector) || !vector.length || vector.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return 'The service did not answer with a list of numbers.'
  if (column.size !== null && vector.length !== column.size) return `${column.name} holds ${column.size} numbers for each row, and this model gives ${vector.length}. Choose the model that filled the column.`
  return null
}

/** The nearest rows first, with how near they are. The vectors themselves are left out, because nobody reads them. */
export function nearSql(detail: TableDetail, column: VectorColumn, near: Near, measure: Measure, request: BrowseRequest, limit: number, engine: VectorEngine): string {
  if (engine === 'qdrant') {
    const problem = 'vector' in near ? vectorProblem(near.vector, column) : null
    if (problem) throw new Error(problem)
    return nearQdrant(detail, column.name, 'vector' in near ? near.vector : near.row['id']!, request, Math.max(1, Math.min(MOST_NEAR, Math.trunc(limit))))
  }
  const col = quoteIdent(column.name, engine)
  const table = qualified(detail.schema, detail.name, engine)
  const own = 'row' in near ? keySql(near.row, detail, engine, false).join(' AND ') : ''
  let to: string
  if ('row' in near) to = `(SELECT ${col} FROM ${table} WHERE ${own})`
  else {
    const problem = vectorProblem(near.vector, column)
    if (problem) throw new Error(problem)
    to = engine === 'postgres' ? `${literal(`[${near.vector.join(',')}]`, 'text', engine)}::${column.type}` : `[${near.vector.join(', ')}]::${column.type}`
  }
  const distance = engine === 'postgres' ? `${col} ${OPERATOR[measure]} ${to}` : `${FUNCTION[measure]}(${col}, ${to})`
  const vectors = new Set(vectorColumns(detail.columns, engine).map((v) => v.name))
  const taken = new Set(detail.columns.map((c) => c.name.toLowerCase()))
  let label = measure === 'euclidean' ? 'distance' : 'closeness'
  while (taken.has(label)) label += '_'
  // For a reader, more is nearer. Only a distance is the other way round.
  const said = measure === 'cosine' ? `round((1 - (${distance}))::numeric, 4)` : measure === 'product' ? `round((-(${distance}))::numeric, 4)` : `round((${distance})::numeric, 4)`
  const shown = engine === 'duckdb' ? said.replaceAll('::numeric', '::DECIMAL(18, 6)') : said
  const where = whereSql(request, detail, engine)
  return `SELECT ${[`${shown} AS ${quoteIdent(label, engine)}`, ...detail.columns.filter((c) => !vectors.has(c.name)).map((c) => quoteIdent(c.name, engine))].join(', ')}
FROM ${table}${where}${where ? ' AND' : ' WHERE'} ${col} IS NOT NULL${own ? ` AND NOT (${own})` : ''}
ORDER BY ${distance}
LIMIT ${Math.max(1, Math.min(MOST_NEAR, Math.trunc(limit)))}`
}

/** A collection of Qdrant is made for one measure. Null where each search can choose. */
export function onlyMeasure(detail: TableDetail, column: VectorColumn, engine: Engine | undefined): Measure | null {
  if (engine !== 'qdrant') return null
  const said = detail.columns.find((c) => c.name === column.name)?.comment
  return said === 'Dot' ? 'product' : said === 'Euclid' || said === 'Manhattan' ? 'euclidean' : 'cosine'
}
/** The measure that an index of the column is made for, so that it is used. Null without such an index. */
export function measureOf(definitions: string[], column: string): Measure | null {
  for (const d of definitions) {
    const m = /USING (?:hnsw|ivfflat) \((.+?) (?:"?[\w$]+"?\.)?(?:vector|halfvec)_(cosine|l2|ip)_ops/i.exec(d)
    if (m && m[1]!.replace(/^"|"$/g, '').replaceAll('""', '"') === column) return (Object.keys(CLASS) as Measure[]).find((k) => CLASS[k] === m[2]!.toLowerCase())!
  }
  return null
}
export const indexesSql = (detail: TableDetail): string => `SELECT indexdef FROM pg_catalog.pg_indexes WHERE schemaname = ${literal(detail.schema, 'text', 'postgres')} AND tablename = ${literal(detail.name, 'text', 'postgres')}`
/** An index that answers in milliseconds what otherwise reads the whole table. It holds up to 2,000 numbers for a vector and 4,000 for a halfvec. */
export function indexSql(detail: TableDetail, column: VectorColumn, measure: Measure): string | null {
  const half = /halfvec/i.test(column.type)
  if (column.size === null || column.size > (half ? 4000 : 2000)) return null
  return `CREATE INDEX CONCURRENTLY ON ${qualified(detail.schema, detail.name, 'postgres')} USING hnsw (${quoteIdent(column.name, 'postgres')} ${half ? 'halfvec' : 'vector'}_${CLASS[measure]}_ops);`
}

/** Models that turn texts into numbers, among all that a service has. */
export const isEmbedder = (model: string): boolean => /embed|(?:^|[/_-])(?:bge|e5|gte|minilm|nomic|arctic|jina|voyage)(?:[/_:.-]|$)/i.test(model)
export interface Embedder {
  /** The service of Ask AI, or Ollama on this computer. Claude has no models of this kind. */
  from: 'assistant' | 'ollama'
  model: string
}
