/** Named values such as :id in a query, which are asked for each time it runs. */
import { unitOf } from './oracle'
import { literal, splitStatements, tokenize } from './sql'
import type { Engine } from './types'

export type ParamKind = 'text' | 'number' | 'sql' | 'null'
export interface Param {
  name: string
  kind: ParamKind
}
export interface ParamValue {
  kind: ParamKind
  text: string
}
interface Place { name: string; start: number; end: number; counts: boolean }

function places(sql: string, engine: Engine): Place[] {
  // Every field of a filter has a colon.
  if (engine === 'mongodb' || engine === 'elastic' || engine === 'couch' || engine === 'qdrant' || engine === 'firestore') return []
  const tokens = tokenize(sql, engine)
  // The code of an Oracle trigger has :new and :old.
  const code = engine === 'oracle' ? splitStatements(sql, engine).filter((s) => unitOf(s.sql)) : []
  return tokens.flatMap((t, i): Place[] => {
    // Cypher has values with names of its own.
    if (engine === 'neo4j') return t.kind === 'word' && /^\$[\p{L}_]/u.test(t.text) ? [{ name: t.text.slice(1), start: t.start, end: t.end, counts: /^(?:limit|skip|offset)$/i.test(tokens[i - 1]?.text ?? '') }] : []
    const word = tokens[i + 1]
    const before = sql[t.start - 1] ?? ' '
    // Not ::casts, := assignments or a[1:n] slices.
    // ClickHouse writes the type of a part of JSON as a.:Int64.
    // DuckDB, Cassandra and DynamoDB write the parts of a value as {'name': value}.
    if (code.some((s) => t.start >= s.start && t.start < s.end)) return []
    if ((engine === 'clickhouse' && before === '.') || ((engine === 'duckdb' || engine === 'cassandra' || engine === 'dynamo' || engine === 'cosmos') && /['"]/.test(before)) || t.text !== ':' || word?.kind !== 'word' || word.start !== t.end || /[\p{L}\p{N}_:[\])]/u.test(before) || !/^[\p{L}_]/u.test(word.text)) return []
    return [{ name: word.text, start: t.start, end: word.end, counts: /^(?:limit|offset|first|next)$/i.test(tokens[i - 1]?.text ?? '') }]
  })
}

export function findParams(sql: string, engine: Engine): Param[] {
  const found = new Map<string, Param>()
  for (const p of places(sql, engine)) {
    // Quoted text compares correctly with a number column, but LIMIT needs a real number.
    if (!found.has(p.name) || p.counts) found.set(p.name, { name: p.name, kind: p.counts ? 'number' : 'text' })
  }
  return [...found.values()]
}

export function fillParams(sql: string, engine: Engine, values: Record<string, ParamValue>): string {
  let out = ''
  let at = 0
  for (const p of places(sql, engine)) {
    const value = values[p.name]
    if (!value) throw new Error(`Enter a value for ${p.name}.`)
    out += sql.slice(at, p.start)
    if (value.kind === 'null') out += 'NULL'
    else if (value.kind === 'sql') out += value.text
    else {
      if (value.kind === 'number' && !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.text.trim())) throw new Error(`"${value.text}" is not a number.`)
      out += value.kind === 'number' ? value.text.trim() : literal(value.text, 'text', engine)
    }
    at = p.end
  }
  return out + sql.slice(at)
}
