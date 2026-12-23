import { parseMysqlTable, type PartShape, type SchemaShape, type TableShape } from '../shared/compare'
import { literal, quoteIdent, qualified } from '../shared/sql'
import type { Engine } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'

/** Reads every table of a schema with all that the server knows about it, for comparing. */
export async function readShape(session: DbSession, engine: Engine, schema: string): Promise<SchemaShape> {
  if (engine === 'mssql') throw new DbError('SQL Server databases cannot be compared yet.')
  if (engine === 'sqlite') throw new DbError('SQLite files cannot be compared yet.')
  const { flavor } = await session.serverInfo()
  const read = async (sql: string): Promise<(string | null)[][]> => {
    const [set] = await session.execute(sql, { maxRows: 500_000 })
    if (set!.truncated) throw new DbError('This schema is too large to compare.')
    return set!.rows as (string | null)[][]
  }
  const s = literal(schema, 'text', engine)

  if (engine === 'mysql') {
    const names = await read(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${s} AND TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED') ORDER BY TABLE_NAME`)
    const tables: TableShape[] = []
    for (const [name] of names) {
      const [row] = await read(`SHOW CREATE TABLE ${qualified(schema, name!, engine)}`)
      if (typeof row?.[1] !== 'string') throw new DbError(`The definition of ${name} could not be read.`)
      tables.push(parseMysqlTable(name!, row[1]))
    }
    return { flavor, tables, enums: [] }
  }

  // With only this schema on the path, names inside it are written without it, so two schemas can be compared.
  await read(`SET search_path TO ${quoteIdent(schema, engine)}`)
  const found = await read(
    `SELECT c.oid::text, c.relname, coalesce(pg_catalog.pg_get_partkeydef(c.oid), '') FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${s} AND c.relkind IN ('r', 'p') AND NOT c.relispartition ORDER BY c.relname`,
  )
  const tables = new Map(found.map(([oid, name, partition]) => [oid!, { name: name!, columns: [], parts: [], options: '', partition: partition! } as TableShape]))
  const inSchema = `(SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.relkind IN ('r', 'p') AND NOT c.relispartition)`
  const columns = await read(
    `SELECT a.attrelid::text, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull::text, coalesce(pg_catalog.pg_get_expr(d.adbin, d.adrelid, true), ''),
       a.attidentity::text, a.attgenerated::text, coalesce(pg_catalog.col_description(a.attrelid, a.attnum), ''),
       CASE WHEN a.attcollation <> t.typcollation THEN (SELECT pg_catalog.quote_ident(collname) FROM pg_catalog.pg_collation WHERE oid = a.attcollation) END,
       (pg_catalog.pg_get_serial_sequence(pg_catalog.quote_ident(${s}) || '.' || pg_catalog.quote_ident(r.relname), a.attname) IS NOT NULL)::text
     FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class r ON r.oid = a.attrelid JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
     LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid IN ${inSchema} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attrelid, a.attnum`,
  )
  for (const [oid, name, base, notNull, value, id, generated, comment, collation, owned] of columns) {
    const type = `${base}${collation ? ` COLLATE ${collation}` : ''}`
    const identity = id === 'a' ? 'ALWAYS' : id === 'd' ? 'BY DEFAULT' : ''
    const strict = notNull === 'true'
    const rest = identity ? ` GENERATED ${identity} AS IDENTITY` : generated ? ` GENERATED ALWAYS AS (${value}) ${generated === 'v' ? 'VIRTUAL' : 'STORED'}` : value ? ` DEFAULT ${value}` : ''
    tables.get(oid!)?.columns.push({
      name: name!, sql: `${type}${rest}${strict ? ' NOT NULL' : ''}`,
      pg: { type, notNull: strict, default: generated ? '' : value!, identity, generated: Boolean(generated), comment: comment!, serial: owned === 'true' && value!.startsWith('nextval(') },
    })
  }
  const part = (oid: string | null | undefined, p: PartShape): unknown => tables.get(oid!)?.parts.push(p)
  for (const [oid, name, kind, sql] of await read(
    `SELECT conrelid::text, conname, contype::text, pg_catalog.pg_get_constraintdef(oid, true) FROM pg_catalog.pg_constraint
     WHERE conrelid IN ${inSchema} AND contype IN ('p', 'u', 'f', 'c', 'x') ORDER BY array_position(ARRAY['p','u','f','c','x'], contype::text), conname`,
  )) part(oid, { kind: kind === 'f' ? 'foreign' : 'constraint', name: name!, sql: sql! })
  for (const [oid, name, sql] of await read(
    `SELECT x.indrelid::text, i.relname, pg_catalog.pg_get_indexdef(x.indexrelid, 0, true) FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid
     WHERE x.indrelid IN ${inSchema} AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid = x.indexrelid AND c.conrelid = x.indrelid) ORDER BY i.relname`,
  )) part(oid, { kind: 'index', name: name!, sql: sql! })
  const enums = new Map<string, string[]>()
  for (const [name, value] of await read(
    `SELECT t.typname, e.enumlabel FROM pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid = e.enumtypid JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
     WHERE n.nspname = ${s} ORDER BY t.typname, e.enumsortorder`,
  )) enums.set(name!, [...(enums.get(name!) ?? []), value!])
  return { flavor, tables: [...tables.values()], enums: [...enums].map(([name, values]) => ({ name, values })) }
}
