/** Descriptions of tables and columns: what the assistant is asked, and how they are saved as comments or as a document. */
import { alterTableSql, draftFrom } from './ddl'
import { literal, qualified } from './sql'
import { isStateless, type Engine, type TableDetail } from './types'

export interface TableNotes { about: string; columns: Record<string, string> }
export const TABLES_AT_ONCE = 6
export const MAX_TABLES = 300

/** The database list says what the tables look like, so the question only names them. */
export const describeQuestion = (tables: string[]): string => `Describe these tables for someone who is new to this database: ${tables.map((t) => JSON.stringify(t)).join(', ')}. Answer with only a JSON array in one code block, with one object for each table. Each object has these keys:
- "table": the name of the table, exactly as it is written here.
- "about": one sentence on what one row stands for and what the table is used for.
- "columns": an object with a short description for each column by its exact name, at most 15 words each. Say what the name does not say already: the unit, what the values mean, which table it points at. Leave out a column when you could only repeat its name.

Go by the names, types, keys and comments. Do not guess at rules of the business as if they were facts.`

/** The descriptions in an answer, for tables and columns that exist. */
export function notesFrom(answer: string, details: TableDetail[]): Map<string, TableNotes> {
  const found = new Map<string, TableNotes>()
  const code = /```[^\n]*\n([\s\S]*?)```/.exec(answer)?.[1] ?? answer
  const start = code.indexOf('[')
  let raw: unknown
  try { raw = JSON.parse(code.slice(start, code.lastIndexOf(']') + 1)) } catch { return found }
  if (start < 0 || !Array.isArray(raw)) return found
  const text = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 500) : '')
  for (const item of raw as (Record<string, unknown> | null)[]) {
    const name = text(item?.['table'])
    const detail = details.find((d) => d.name === name || `${d.schema}.${d.name}` === name)
    if (!item || !detail) continue
    const given = typeof item['columns'] === 'object' && item['columns'] !== null ? (item['columns'] as Record<string, unknown>) : {}
    found.set(detail.name, { about: text(item['about']), columns: Object.fromEntries(detail.columns.flatMap((c) => (text(given[c.name]) ? [[c.name, text(given[c.name])]] : []))) })
  }
  return found
}

export const canComment = (engine: Engine): boolean => engine !== 'sqlite' && engine !== 'mongodb' && engine !== 'redis' && engine !== 'elastic' && engine !== 'cassandra' && engine !== 'dynamo' && engine !== 'cosmos' && engine !== 'influx' && engine !== 'couch' && engine !== 'qdrant' && engine !== 'kafka' && engine !== 'firestore' && engine !== 'neo4j' && engine !== 'spanner'

/** Statements that save new descriptions as comments. MySQL needs its own CREATE TABLE, to repeat each column as it is. */
export function commentSql(detail: TableDetail, notes: TableNotes, engine: Engine, createSql: string): string[] {
  const table = qualified(detail.schema, detail.name, engine)
  const out: string[] = []
  const about = notes.about.trim()
  if (about) {
    const words = literal(about, 'text', engine, true)
    if (engine === 'mysql') out.push(`ALTER TABLE ${table} COMMENT = ${words}`)
    if (engine === 'postgres' || engine === 'redshift' || engine === 'duckdb' || engine === 'oracle' || engine === 'snowflake' || engine === 'trino' || engine === 'databricks' || engine === 'hana' || engine === 'db2') out.push(`COMMENT ON ${isStateless(engine) && engine !== 'databricks' ? detail.kind.toUpperCase() : 'TABLE'} ${table} IS ${words}`)
    if (engine === 'bigquery') out.push(`ALTER ${detail.kind.toUpperCase()} ${table} SET OPTIONS (description = ${words})`)
    if (engine === 'clickhouse') out.push(`ALTER TABLE ${table} MODIFY COMMENT ${words}`)
    if (engine === 'mssql') {
      const place = `N'MS_Description', ${words}, N'SCHEMA', ${literal(detail.schema, 'text', engine)}, N'TABLE', ${literal(detail.name, 'text', engine)}`
      out.push(`IF EXISTS (SELECT 1 FROM sys.extended_properties WHERE class = 1 AND major_id = OBJECT_ID(${literal(table, 'text', engine)}) AND minor_id = 0 AND name = N'MS_Description')
  EXEC sys.sp_updateextendedproperty ${place}
ELSE
  EXEC sys.sp_addextendedproperty ${place}`)
    }
  }
  const before = draftFrom(detail, engine, createSql)
  const after = { ...before, columns: before.columns.map((c) => {
    const text = notes.columns[c.name]?.trim()
    return text && !c.locked ? { ...c, comment: text } : c
  }) }
  return [...out, ...alterTableSql(detail.schema, before, after, engine)]
}

const cell = (text: string): string => text.replace(/\s+/g, ' ').replaceAll('|', '\\|').trim()

/** A document that lists every table with its columns, as Markdown. */
export function dictionary(title: string, tables: { detail: TableDetail; notes: TableNotes }[]): string {
  const lines = [`# ${title}`, '']
  for (const { detail, notes } of tables) {
    lines.push(`## ${detail.name}`, '')
    if (notes.about.trim()) lines.push(notes.about.trim(), '')
    lines.push('| Column | Type | Description |', '|---|---|---|')
    for (const c of detail.columns) {
      const key = detail.foreignKeys.find((f) => f.columns.length === 1 && f.columns[0] === c.name)
      const extra = [c.primaryKey ? 'Primary key.' : '', key ? `Points at ${key.refTable}.` : '', c.nullable ? '' : c.primaryKey ? '' : 'Required.'].filter(Boolean).join(' ')
      lines.push(`| ${cell(c.name)} | ${cell(c.type)} | ${cell([notes.columns[c.name] ?? c.comment, extra].filter(Boolean).join(' '))} |`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
