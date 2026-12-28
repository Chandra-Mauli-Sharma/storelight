import { parseMysqlTable, type PartShape, type SchemaShape, type TableShape } from '../shared/compare'
import { literal, quoteIdent, qualified, tokenize } from '../shared/sql'
import type { Engine } from '../shared/types'
import type { DbSession } from './driver'
import { cutSchema, type CodeShape } from '../shared/compareCode'
import { parseDuckdbTable } from '../shared/compareDuckdb'
import { inFile } from './duckdb'
import { parseSqliteTable } from '../shared/compareSqlite'
import { readCode } from './codeShape'
import { oracleTables } from './oracleShape'
import { DbError } from './errors'
import { columnsSql, indexesSql, readIndexes } from './mssqlCatalog'

/** Reads every table of a schema with all that the server knows about it, for comparing. With `code`, views, routines and triggers too. */
export async function readShape(session: DbSession, engine: Engine, schema: string, code = false): Promise<SchemaShape> {
  const read = async (sql: string): Promise<(string | null)[][]> => {
    const [set] = await session.execute(sql, { maxRows: 500_000 })
    if (set!.truncated) throw new DbError('This schema is too large to compare.')
    return set!.rows as (string | null)[][]
  }
  // Names of this schema then come without it, so that two schemas can be compared.
  if (code && engine === 'mysql') await read(`USE ${quoteIdent(schema, engine)}`)
  if (engine === 'sqlite') {
    // Tables that belong to a virtual one come and go with it, and those of SQLite itself cannot be changed.
    const all = await read(
      `SELECT m.type, m.name, m.tbl_name, m.sql FROM ${quoteIdent(schema, engine)}.sqlite_schema m WHERE m.sql IS NOT NULL AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND m.tbl_name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
         AND m.tbl_name NOT IN (SELECT name FROM pragma_table_list WHERE type = 'shadow' AND schema = ${literal(schema, 'text', engine)}) ORDER BY m.name COLLATE NOCASE`,
    )
    const tables = all.filter(([type]) => type === 'table').map(([, name, , sql]) => parseSqliteTable(name!, sql!))
    for (const [type, name, table, sql] of all) if (type === 'index') tables.find((t) => t.name.toLowerCase() === table!.toLowerCase())?.parts.push({ kind: 'index', name: name!, sql: sql! })
    const made = all.filter(([type]) => type === 'view' || type === 'trigger').sort((x, y) => Number(x[0] === 'trigger') - Number(y[0] === 'trigger'))
    return { flavor: 'SQLite', tables, enums: [], schema, ...(code ? { code: made.map(([type, name, table, sql]): CodeShape => ({ kind: type as 'view' | 'trigger', name: name!, ...(type === 'trigger' ? { table: table! } : {}), parts: [sql!], form: '', needs: [] })) } : {}) }
  }
  if (engine === 'duckdb') return readDuckdb(read, schema, code)
  const shape = await readTables(session, engine, schema)
  return code ? { ...shape, schema, code: await readCode(read, engine, schema, shape.tables.map((t) => t.name)) } : shape
}

async function readDuckdb(read: (sql: string) => Promise<(string | null)[][]>, schema: string, withCode: boolean): Promise<SchemaShape> {
  const at = inFile(schema, 'current_database()')
  const q = (name: string): string => quoteIdent(name, 'duckdb')
  const [tables, comments, indexes, sequences] = [
    await read(`SELECT table_name, sql, comment FROM duckdb_tables() WHERE ${at} ORDER BY lower(table_name)`),
    await read(`SELECT table_name, column_name, comment FROM duckdb_columns() WHERE ${at} AND comment IS NOT NULL`),
    await read(`SELECT table_name, index_name, sql FROM duckdb_indexes() WHERE ${at} AND sql IS NOT NULL ORDER BY index_name`),
    await read(`SELECT sequence_name, start_value, 'INCREMENT BY ' || increment_by || ' MINVALUE ' || min_value || ' MAXVALUE ' || max_value || CASE WHEN cycle THEN ' CYCLE' ELSE ' NO CYCLE' END FROM duckdb_sequences() WHERE ${at} ORDER BY sequence_name`),
  ]
  const views = await read(`SELECT view_name, sql FROM duckdb_views() WHERE ${at} AND NOT internal ORDER BY view_name`)
  const macros = new Map<string, { rows: boolean; ways: string[] }>()
  for (const [name, kind, parameters, body] of await read(`SELECT function_name, function_type, array_to_string(parameters, ', '), macro_definition FROM duckdb_functions() WHERE ${at} AND NOT internal AND function_type IN ('macro', 'table_macro') ORDER BY function_name, function_oid`)) {
    const macro = macros.get(name!) ?? { rows: kind === 'table_macro', ways: [] }
    macro.ways.push(`(${parameters}) AS ${macro.rows ? 'TABLE ' : ''}${body}`)
    macros.set(name!, macro)
  }
  const names = new Set([...tables, ...views, ...[...macros.keys()].map((m) => [m]), ...sequences].map(([name]) => name!))
  const local = (sql: string): string => cutSchema(sql, 'duckdb', schema, names).join('').replace(/;\s*$/, '')
  const shape: SchemaShape = {
    flavor: 'DuckDB', enums: [], schema, sequences: sequences.map(([name, start, options]) => ({ name: name!, start: start!, options: options! })),
    tables: tables.map(([name, sql, comment]) => {
      const t = parseDuckdbTable(name!, sql!, schema, names)
      return {
        ...t, options: comment ?? '', columns: t.columns.map((c) => { const said = comments.find(([table, column]) => table === name && column === c.name)?.[2]; return said ? { ...c, comment: said } : c }),
        parts: [...t.parts, ...indexes.filter(([table]) => table === name).map(([, index, made]): PartShape => ({ kind: 'index', name: index!, sql: local(made!) }))],
      }
    }),
  }
  if (!withCode) return shape
  const ids = new Map([...tables.map(([n]) => [n!, `table/${n}`]), ...views.map(([n]) => [n!, `view/${n}`]), ...[...macros.keys()].map((n) => [n, `function/${n}`])] as [string, string][])
  const uses = (own: string, sql: string): string[] => [...ids].filter(([name, id]) => id !== own && sql.toLowerCase().includes(name.toLowerCase())).map(([, id]) => id)
  /** What comes after the name, with the name of the schema cut out in front of it. */
  const made = (kind: string, name: string, rest: string): string[] => { const [first, ...others] = cutSchema(rest, 'duckdb', schema, names); return [`CREATE OR REPLACE ${kind} `, `${q(name)}${first}`, ...others] }
  const triggers = await read(`SELECT trigger_name, table_name, sql FROM duckdb_triggers() WHERE ${at} ORDER BY trigger_name`).catch(() => [])
  shape.code = [
    ...views.map(([name, sql]): CodeShape => {
      const as = tokenize(sql!, 'duckdb').find((t) => t.depth === 0 && /^(?:as|\()$/i.test(t.text))!
      return { kind: 'view', name: name!, parts: made('VIEW', name!, ` ${sql!.slice(as.start).replace(/;\s*$/, '')}`), form: '', needs: uses(`view/${name}`, sql!) }
    }),
    ...[...macros].map(([name, { rows, ways }]): CodeShape => ({ kind: 'function', name, ...(rows ? { rows: true as const } : {}), parts: made('MACRO', name, ways.join(', ')), form: rows ? 'rows' : '', needs: uses(`function/${name}`, ways.join()) })),
    ...triggers.map(([name, table, sql]): CodeShape => ({ kind: 'trigger', name: name!, table: table!, parts: [local(sql!)], form: sql!, needs: [] })),
  ]
  return shape
}

async function readTables(session: DbSession, engine: Engine, schema: string): Promise<SchemaShape> {
  const { flavor } = await session.serverInfo()
  const read = async (sql: string): Promise<(string | null)[][]> => {
    const [set] = await session.execute(sql, { maxRows: 500_000 })
    if (set!.truncated) throw new DbError('This schema is too large to compare.')
    return set!.rows as (string | null)[][]
  }
  if (engine === 'oracle') return { flavor, enums: [], tables: await oracleTables(read, schema) }
  const s = literal(schema, 'text', engine)

  if (engine === 'mssql') {
    const inSchema = `o.schema_id = SCHEMA_ID(${s})`
    const [folds] = await read("SELECT CASE WHEN N'a' = N'A' COLLATE DATABASE_DEFAULT THEN 1 ELSE 0 END")
    const q = (name: string): string => quoteIdent(name, engine)
    const tables = new Map<string, TableShape>()
    // The table that keeps the history of another one belongs to that one.
    for (const [id, name, special, comment] of await read(
      `SELECT o.object_id, o.name, CASE WHEN o.is_memory_optimized = 1 THEN 'memory-optimized' WHEN o.temporal_type = 2 THEN 'temporal' WHEN o.is_node = 1 OR o.is_edge = 1 THEN 'a graph table'
         WHEN EXISTS (SELECT 1 FROM sys.partitions p WHERE p.object_id = o.object_id AND p.partition_number > 1) THEN 'partitioned' ELSE '' END, CAST(x.value AS nvarchar(4000))
       FROM sys.tables o LEFT JOIN sys.extended_properties x ON x.class = 1 AND x.major_id = o.object_id AND x.minor_id = 0 AND x.name = 'MS_Description'
       WHERE o.is_ms_shipped = 0 AND o.temporal_type <> 1 AND o.is_external = 0 AND ${inSchema} ORDER BY o.name`,
    )) tables.set(id!, { name: name!, columns: [], parts: [], options: comment ?? '', partition: special! })
    const extras = new Map((await read(
      `SELECT CAST(c.object_id AS varchar(20)) + '/' + c.name, d.definition, d.name, d.is_system_named, CAST(x.value AS nvarchar(4000)) FROM sys.columns c JOIN sys.tables o ON o.object_id = c.object_id
         LEFT JOIN sys.default_constraints d ON d.parent_object_id = c.object_id AND d.parent_column_id = c.column_id
         LEFT JOIN sys.extended_properties x ON x.class = 1 AND x.major_id = c.object_id AND x.minor_id = c.column_id AND x.name = 'MS_Description'
       WHERE ${inSchema} AND (d.name IS NOT NULL OR x.name IS NOT NULL)`,
    )).map((r) => [r[0]!, r]))
    for (const [id, name, base, nullable, computed, seed, step, , collation, guid] of await read(columnsSql(inSchema))) {
      const [, value, defaultName, auto, comment] = extras.get(`${id}/${name}`) ?? []
      const type = `${base}${collation ? ` COLLATE ${collation}` : ''}`
      const identity = seed ? `${seed},${step}` : ''
      tables.get(id!)?.columns.push({
        name: name!,
        sql: computed ? `AS ${computed}` : [type, identity && `IDENTITY(${identity})`, guid === '1' && 'ROWGUIDCOL', value && `DEFAULT ${value}`, nullable === '0' && 'NOT NULL'].filter(Boolean).join(' '),
        ms: { type, notNull: nullable === '0', default: value ?? '', defaultName: defaultName ?? '', defaultAuto: auto === '1', identity, computed: computed ?? '', guid: guid === '1', comment: comment ?? '' },
      })
    }
    for (const [id, rows] of Map.groupBy(await read(indexesSql(inSchema)), (r) => r[0]!)) {
      const table = tables.get(id)
      for (const i of readIndexes(rows)) {
        if (i.kind !== 'index') table?.parts.push({ kind: i.kind === 'primary' ? 'primary' : 'constraint', name: i.name, sql: i.head, auto: i.auto })
        else { const tail = `${q(table?.name ?? '')}${i.tail}`; table?.parts.push({ kind: 'index', name: i.name, sql: i.head + tail, local: [i.head, tail] }) }
      }
    }
    for (const [id, name, definition, auto] of await read(`SELECT c.parent_object_id, c.name, c.definition, c.is_system_named FROM sys.check_constraints c JOIN sys.tables o ON o.object_id = c.parent_object_id WHERE ${inSchema} ORDER BY c.name`)) {
      tables.get(id!)?.parts.push({ kind: 'constraint', name: name!, sql: `CHECK ${definition}`, auto: auto === '1' })
    }
    const keys = await read(
      `SELECT f.object_id, f.parent_object_id, f.name, f.is_system_named, r.name, CASE WHEN r.schema_id <> o.schema_id THEN SCHEMA_NAME(r.schema_id) END, COL_NAME(k.parent_object_id, k.parent_column_id), COL_NAME(k.referenced_object_id, k.referenced_column_id),
         REPLACE(f.update_referential_action_desc, '_', ' '), REPLACE(f.delete_referential_action_desc, '_', ' ')
       FROM sys.foreign_keys f JOIN sys.tables o ON o.object_id = f.parent_object_id JOIN sys.tables r ON r.object_id = f.referenced_object_id JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id
       WHERE ${inSchema} ORDER BY f.name, f.object_id, k.constraint_column_id`,
    )
    for (const parts of Map.groupBy(keys, (k) => k[0]!).values()) {
      const [, id, name, auto, to, elsewhere, , , update, remove] = parts[0]!
      const head = `FOREIGN KEY (${parts.map((p) => q(p[6]!)).join(', ')}) REFERENCES `
      const tail = `${q(to!)} (${parts.map((p) => q(p[7]!)).join(', ')})${update === 'NO ACTION' ? '' : ` ON UPDATE ${update}`}${remove === 'NO ACTION' ? '' : ` ON DELETE ${remove}`}`
      tables.get(id!)?.parts.push({ kind: 'foreign', name: name!, auto: auto === '1', ...(elsewhere ? { sql: `${head}${q(elsewhere)}.${tail}` } : { sql: head + tail, local: [head, tail] as [string, string], to: to! }) })
    }
    return { flavor, tables: [...tables.values()], enums: [], schema, caseless: folds?.[0] === '1' }
  }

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
