/** Reads the views, routines and triggers of a schema, for comparing. */
import { codeId, cutSchema, type CodeKind, type CodeShape } from '../shared/compareCode'
import { oracleCode } from './oracleShape'
import { editScript } from '../shared/routines'
import { literal, qualified, quoteIdent } from '../shared/sql'
import type { Engine } from '../shared/types'

type Read = (sql: string) => Promise<(string | null)[][]>
type Found = Omit<CodeShape, 'parts' | 'needs'> & { sql: string | null; needs?: string[] }

/** `read` must already look in this schema first, so that names come without it. */
export async function readCode(read: Read, engine: Engine, schema: string, tables: string[]): Promise<CodeShape[]> {
  const found: Found[] = engine === 'oracle' ? await oracleCode(read, schema) : await (engine === 'mysql' ? mysqlCode : engine === 'postgres' ? postgresCode : mssqlCode)(read, schema)
  const names = new Set([...tables, ...found.map((f) => f.name)])
  return found.map(({ sql, needs = [], ...rest }) => ({ ...rest, needs, parts: sql === null ? null : cutSchema(sql, engine, schema, names) }))
}

async function mysqlCode(read: Read, schema: string): Promise<Found[]> {
  const s = literal(schema, 'text', 'mysql')
  const list = async (kind: CodeKind, sql: string): Promise<{ kind: CodeKind; name: string; table?: string }[]> => (await read(sql)).map(([name, table]) => ({ kind, name: name!, ...(table ? { table } : {}) }))
  const views = await list('view', `SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ${s} ORDER BY TABLE_NAME`)
  const all = [
    ...views,
    ...await list('function', `SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${s} AND ROUTINE_TYPE = 'FUNCTION' ORDER BY ROUTINE_NAME`),
    ...await list('procedure', `SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ${s} AND ROUTINE_TYPE = 'PROCEDURE' ORDER BY ROUTINE_NAME`),
    ...await list('trigger', `SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${s} ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`),
  ]
  const out: Found[] = []
  for (const o of all) {
    const [row] = await read(`SHOW CREATE ${o.kind.toUpperCase()} ${qualified(schema, o.name, 'mysql')}`)
    // The user who made it is another one on every server.
    const sql = row?.[o.kind === 'view' ? 1 : 2]?.replace(/\sDEFINER\s*=\s*(?:`(?:[^`]|``)*`|'[^']*'|[^\s@]+)(?:\s*@\s*(?:`(?:[^`]|``)*`|'[^']*'|\S+))?/i, '') ?? null
    const mode = o.kind === 'view' ? '' : row?.[1] ?? ''
    const needs = o.kind === 'view' && sql ? views.filter((v) => v.name !== o.name && sql.includes(quoteIdent(v.name, 'mysql'))).map((v) => codeId(v, 'mysql')) : []
    out.push({ ...o, sql, needs, form: '', ...(/ANSI_QUOTES|PIPES_AS_CONCAT|NO_BACKSLASH_ESCAPES|IGNORE_SPACE|ORACLE/.test(mode) ? { mode } : {}) })
  }
  return out
}

async function postgresCode(read: Read, schema: string): Promise<Found[]> {
  const s = literal(schema, 'text', 'postgres')
  const mine = (catalog: string, oid: string): string => `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend e WHERE e.classid = '${catalog}'::regclass AND e.objid = ${oid} AND e.deptype = 'e')`
  const args = 'pg_catalog.oidvectortypes(p.proargtypes)'
  const uses = new Map<string, string[]>()
  for (const [oid, kind, name] of await read(
    `SELECT DISTINCT r.ev_class::text, CASE WHEN c.relkind IN ('v', 'm') THEN 'view' ELSE 'table' END, c.relname FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.oid
       JOIN pg_catalog.pg_class c ON d.refclassid = 'pg_catalog.pg_class'::regclass AND c.oid = d.refobjid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.oid <> r.ev_class
     UNION SELECT DISTINCT r.ev_class::text, 'function', p.proname || '(' || ${args} || ')' FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.oid
       JOIN pg_catalog.pg_proc p ON d.refclassid = 'pg_catalog.pg_proc'::regclass AND p.oid = d.refobjid JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${s}`,
  )) uses.set(oid!, [...(uses.get(oid!) ?? []), `${kind}/${name}`])
  const columns = new Map<string, string[]>()
  const views = await read(
    `SELECT c.oid::text, c.relname, c.relkind::text, pg_catalog.pg_get_viewdef(c.oid, true), pg_catalog.array_to_string(c.reloptions, ', '),
       (SELECT string_agg(pg_catalog.pg_get_indexdef(x.indexrelid, 0, true), E';\\n\\n' ORDER BY x.indexrelid::regclass::text) FROM pg_catalog.pg_index x WHERE x.indrelid = c.oid)
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.relkind IN ('v', 'm') AND ${mine('pg_catalog.pg_class', 'c.oid')} ORDER BY c.relname`,
  )
  for (const [oid, name, type] of await read(
    `SELECT a.attrelid::text, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${s} AND c.relkind = 'v' AND a.attnum > 0 ORDER BY a.attrelid, a.attnum`,
  )) columns.set(oid!, [...(columns.get(oid!) ?? []), `${name} ${type}`])
  const routines = await read(
    `SELECT p.proname, p.prokind::text, ${args}, pg_catalog.pg_get_functiondef(p.oid), pg_catalog.pg_get_function_arguments(p.oid), pg_catalog.pg_get_function_result(p.oid)
     FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ${s} AND p.prokind IN ('f', 'p', 'w') AND ${mine('pg_catalog.pg_proc', 'p.oid')} ORDER BY p.proname, 3`,
  )
  const triggers = await read(
    `SELECT t.tgname, c.relname, pg_catalog.pg_get_triggerdef(t.oid, true) FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ${s} AND NOT t.tgisinternal AND NOT c.relispartition ORDER BY c.relname, t.tgname`,
  )
  return [
    ...views.map(([oid, name, kind, body, options, indexes]): Found => {
      const head = `${quoteIdent(name!, 'postgres')}${options ? ` WITH (${options})` : ''} AS\n${body!.replace(/;\s*$/, '')}`
      const sql = kind === 'v' ? `CREATE OR REPLACE VIEW ${head}` : `CREATE MATERIALIZED VIEW ${head}${indexes ? `;\n\n${indexes}` : ''}`
      return { kind: kind === 'v' ? 'view' : 'materialized view', name: name!, sql, needs: uses.get(oid!) ?? [], ...(kind === 'v' ? { form: 'view', columns: columns.get(oid!) ?? [] } : { form: sql }) }
    }),
    ...routines.map(([name, kind, signature, sql, all, result]): Found => ({ kind: kind === 'p' ? 'procedure' : 'function', name: name!, signature: signature!, sql: sql!, form: `(${all}) ${result ?? ''}` })),
    ...triggers.map(([name, table, sql]): Found => ({ kind: 'trigger', name: name!, table: table!, sql: sql!, form: sql! })),
  ]
}

async function mssqlCode(read: Read, schema: string): Promise<Found[]> {
  const where = `o.schema_id = SCHEMA_ID(${literal(schema, 'text', 'mssql')}) AND o.is_ms_shipped = 0`
  const KIND: Record<string, CodeKind> = { V: 'view', FN: 'function', IF: 'function', TF: 'function', P: 'procedure', TR: 'trigger' }
  const uses = new Map<string, string[]>()
  for (const [id, type, name] of await read(
    `SELECT DISTINCT d.referencing_id, RTRIM(r.type), r.name FROM sys.sql_expression_dependencies d JOIN sys.objects o ON o.object_id = d.referencing_id JOIN sys.objects r ON r.object_id = d.referenced_id
     WHERE ${where} AND r.schema_id = o.schema_id AND r.object_id <> o.object_id`,
  )) uses.set(id!, [...(uses.get(id!) ?? []), `${KIND[type!] ?? 'table'}/${name}`])
  return (await read(
    `SELECT o.object_id, o.name, RTRIM(o.type), OBJECT_NAME(o.parent_object_id), m.definition FROM sys.objects o JOIN sys.sql_modules m ON m.object_id = o.object_id
     WHERE ${where} AND o.type IN ('V', 'FN', 'IF', 'TF', 'P', 'TR') ORDER BY o.name`,
  )).map(([id, name, type, table, definition]): Found => {
    const object = { kind: KIND[type!]!, name: name!, ...(type === 'TR' ? { table: table! } : {}) }
    return { ...object, sql: definition ? editScript('mssql', schema, object, definition).trimEnd().replace(/;$/, '') : null, needs: uses.get(id!) ?? [], form: type === 'TR' ? table! : type! }
  })
}
