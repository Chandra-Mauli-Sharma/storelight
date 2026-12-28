import type { Diagram } from '../shared/diagram'
import { redshiftKind } from '../shared/redshift'
import { literal, qualified, quoteIdent } from '../shared/sql'
import type { DbObject, ForeignKey, ServerInfo, ServerProcess, TableColumn, TableDetail, TableIndex } from '../shared/types'
import { diagramOf, incomingKeys } from './driver'
import { DbError } from './errors'
import { PostgresSession } from './postgres'

type Row = (string | null)[]
interface Constraint { name: string; type: string; schema: string; table: string; columns: string[]; refSchema: string; refTable: string; refColumns: string[] }

const text = (value: string): string => literal(value, 'text', 'redshift')
/** Tables that hold the rows of a materialized view, which nobody opens by themselves. */
const INSIDE = /^mv_tbl__.*__\d+$/
const OWN = ['pg_catalog', 'information_schema', 'pg_internal', 'pg_automv', 'pg_auto_copy', 'pg_mv', 'pg_s3', 'catalog_history']

/**
 * Amazon Redshift. Queries run as on PostgreSQL. Its catalog is older and has no arrays that can be opened,
 * so keys are read as text and put together here, and what is not in it comes from the views of Redshift.
 */
export class RedshiftSession extends PostgresSession {
  override async serverInfo(): Promise<ServerInfo> {
    const [info] = await this.read('SELECT version(), current_database()')
    const databases = await this.read(`SELECT datname FROM pg_catalog.pg_database WHERE datname NOT IN ('template0', 'template1', 'padb_harvest', 'sys:internal') AND has_database_privilege(datname, 'CONNECT') ORDER BY datname`)
    const schemas = await this.read(`SELECT schema_name FROM svv_all_schemas WHERE database_name = current_database() ORDER BY schema_name`)
    const names = schemas.map((r) => r[0]!.trim()).filter((s) => !/^pg_(?:toast|temp)/.test(s))
    const place = (s: string): number => (s === 'public' ? 0 : OWN.includes(s) ? 2 : 1)
    return {
      version: /Redshift ([\d.]+)/.exec(info?.[0] ?? '')?.[1] ?? '', flavor: 'Redshift', encrypted: this.encrypted, database: info?.[1] ?? '',
      databases: databases.map((r) => r[0]!), schemas: [...new Set([...names, 'pg_catalog'])].sort((a, b) => place(a) - place(b) || (a < b ? -1 : 1)),
    }
  }

  override async listObjects(schema: string): Promise<DbObject[]> {
    const s = text(schema)
    if (schema === 'pg_catalog' || schema === 'information_schema') {
      const rows = await this.read(`SELECT c.relname, c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.relkind IN ('r', 'v') ORDER BY c.relname`)
      return rows.map(([name, kind]) => ({ name: name!, kind: kind === 'v' ? 'view' : 'table', rowEstimate: null, sizeBytes: null }))
    }
    const tables = await this.read(`SELECT table_name, table_type FROM svv_all_tables WHERE database_name = current_database() AND schema_name = ${s} ORDER BY table_name`)
    const kept = new Set((await this.maybe(`SELECT name FROM svv_mv_info WHERE database_name = current_database() AND schema_name = ${s}`)).map((r) => r[0]!.trim()))
    // Only an administrator can read how large tables are, unless others were allowed to.
    const sizes = new Map((await this.maybe(`SELECT "table", CAST(tbl_rows AS bigint), size FROM svv_table_info WHERE "schema" = ${s}`)).map((r) => [r[0]!, r]))
    const routines = await this.maybe(`SELECT function_name, function_type, argument_type FROM svv_redshift_functions WHERE database_name = current_database() AND schema_name = ${s} ORDER BY function_name`)
    return [
      ...tables.map((r) => ({ name: r[0]!.trim(), type: r[1] ?? '' })).filter((t) => !INSIDE.test(t.name)).map(({ name, type }): DbObject => {
        const size = sizes.get(name)
        const kind = kept.has(name) ? 'materialized view' : /view/i.test(type) ? 'view' : 'table'
        return { name, kind, rowEstimate: kind === 'table' && size?.[1] ? Number(size[1]) : null, sizeBytes: kind === 'table' && size?.[2] ? Number(size[2]) * 1_048_576 : null }
      }),
      ...routines.map(([name, type, args]): DbObject => ({ name: name!.trim(), kind: /procedure/i.test(type ?? '') ? 'procedure' : 'function', signature: args?.trim() ?? '', rowEstimate: null, sizeBytes: null })),
    ]
  }

  /** What needs a right that many do not have. In an open transaction a refusal would end it, so then it is not asked. */
  private async maybe(sql: string): Promise<Row[]> {
    if (this.inTransaction) return []
    return this.read(sql).catch((error: unknown) => {
      if (this.alive && (error as { code?: string }).code !== 'CANCELLED') return []
      throw error
    })
  }

  private async constraints(where: string): Promise<Constraint[]> {
    const rows = await this.read(
      `SELECT c.conname, c.contype, n.nspname, t.relname, array_to_string(c.conkey, ' '), rn.nspname, r.relname, array_to_string(c.confkey, ' '), c.conrelid, c.confrelid
       FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       LEFT JOIN pg_catalog.pg_class r ON r.oid = c.confrelid LEFT JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
       WHERE c.contype IN ('p', 'u', 'f') AND ${where} ORDER BY n.nspname, t.relname, c.conname`)
    const ids = [...new Set(rows.flatMap((r) => [r[8]!, r[9] ?? '0']))].filter((id) => id !== '0')
    const names = new Map(ids.length ? (await this.read(`SELECT attrelid, attnum, attname FROM pg_catalog.pg_attribute WHERE attrelid IN (${ids.map(Number).join(', ')}) AND attnum > 0`)).map((r) => [`${r[0]}.${r[1]}`, r[2]!]) : [])
    const list = (table: string | null, places: string | null): string[] => (places ?? '').split(' ').filter(Boolean).flatMap((n) => names.get(`${table}.${n}`) ?? [])
    return rows.map((r) => ({ name: r[0]!, type: r[1]!, schema: r[2]!, table: r[3]!, columns: list(r[8]!, r[4]!), refSchema: r[5] ?? '', refTable: r[6] ?? '', refColumns: list(r[9]!, r[7]!) }))
  }

  override async describeTable(schema: string, table: string): Promise<TableDetail> {
    const [s, t] = [text(schema), text(table)]
    const [found] = await this.read(`SELECT c.oid, c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ${s} AND c.relname = ${t} AND c.relkind IN ('r', 'v')`)
    const oid = found?.[0]
    let columns = !oid ? [] : (await this.read(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), col_description(a.attrelid, a.attnum)
       FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = ${Number(oid)} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`)).map((r) => ({ name: r[0]!, type: r[1]!, needed: r[2] === 'true', def: r[3], comment: r[4] ?? '' }))
    // Tables in S3, shared ones and views that are bound late are only known to the views of Redshift.
    if (!columns.length) {
      columns = (await this.read(`SELECT column_name, data_type, is_nullable, column_default, remarks FROM svv_all_columns WHERE database_name = current_database() AND schema_name = ${s} AND table_name = ${t} ORDER BY ordinal_position`))
        .map((r) => ({ name: r[0]!.trim(), type: r[1]!.trim().toLowerCase(), needed: /^no$/i.test(r[2]?.trim() ?? ''), def: r[3] || null, comment: r[4] ?? '' }))
    }
    if (!oid && !columns.length) throw new DbError(`${schema}.${table} no longer exists.`, { code: 'NOT_FOUND' })
    const [own, others] = oid && found[1] === 'r' ? [await this.constraints(`c.conrelid = ${Number(oid)}`), await this.constraints(`c.contype = 'f' AND c.confrelid = ${Number(oid)}`)] : [[], []]
    const view = found?.[1] === 'v'
    const kept = view && (await this.maybe(`SELECT name FROM svv_mv_info WHERE database_name = current_database() AND schema_name = ${s} AND name = ${t}`)).length > 0
    const primary = own.find((c) => c.type === 'p')
    return {
      schema, name: table, kind: kept ? 'materialized view' : view ? 'view' : 'table',
      columns: columns.map(({ name, type, needed, def, comment }): TableColumn => {
        const numbered = /^"?(?:default_)?identity"?\(/i.test(def ?? '')
        return { name, type, kind: redshiftKind(type), nullable: !needed, default: numbered ? null : (def ?? null), primaryKey: primary?.columns.includes(name) ?? false, generated: false, autoIncrement: numbered, comment }
      }),
      indexes: own.filter((c) => c.type !== 'f').map((c): TableIndex => ({ name: c.name, columns: c.columns, unique: true, primary: c.type === 'p', method: 'not checked', constraint: true })),
      foreignKeys: own.filter((c) => c.type === 'f').map((c): ForeignKey => ({ name: c.name, columns: c.columns, refSchema: c.refSchema, refTable: c.refTable, refColumns: c.refColumns, onUpdate: '', onDelete: '' })),
      referencedBy: incomingKeys(others.flatMap((c) => c.columns.map((column, i) => [c.name, c.schema, c.table, column, c.refColumns[i] ?? null]))),
      // Two rows can have the same key, so it only puts rows in order.
      rowKey: [], ...(primary ? { pageOrder: primary.columns } : {}),
    }
  }

  override async diagram(schema: string): Promise<Diagram> {
    const keys = await this.constraints(`n.nspname = ${text(schema)}`)
    const primary = new Set(keys.filter((k) => k.type === 'p').flatMap((k) => k.columns.map((c) => JSON.stringify([k.table, c]))))
    const columns = await this.read(
      `SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped WHERE n.nspname = ${text(schema)} AND c.relkind = 'r' ORDER BY c.relname, a.attnum`)
    return diagramOf(
      columns.filter((r) => !INSIDE.test(r[0]!)).map((r) => [...r, primary.has(JSON.stringify([r[0], r[1]])) ? 'true' : 'false']),
      keys.filter((k) => k.type === 'f' && k.refSchema === schema).flatMap((k) => k.columns.map((c, i) => [k.name, k.table, c, k.refTable, k.refColumns[i] ?? null])),
    )
  }

  override async columnNames(schema: string): Promise<Record<string, string[]>> {
    const rows = await this.read(schema === 'pg_catalog'
      ? `SELECT c.relname, a.attname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped WHERE n.nspname = 'pg_catalog' AND c.relkind IN ('r', 'v') ORDER BY c.relname, a.attnum`
      : `SELECT table_name, column_name FROM svv_all_columns WHERE database_name = current_database() AND schema_name = ${text(schema)} ORDER BY table_name, ordinal_position`)
    const out: Record<string, string[]> = Object.create(null)
    for (const [table, column] of rows) if (!INSIDE.test(table!.trim())) (out[table!.trim()] ??= []).push(column!.trim())
    return { ...out }
  }

  override async definition(schema: string, object: Pick<DbObject, 'name' | 'kind' | 'signature' | 'table'>): Promise<string> {
    const name = qualified(schema, object.name, 'redshift')
    if (object.kind === 'table') return `${await this.shown(`SHOW TABLE ${name}`)}`
    if (object.kind === 'procedure') return this.shown(`SHOW PROCEDURE ${name}(${object.signature ?? ''})`)
    if (object.kind === 'function') {
      const [row] = await this.read(
        `SELECT p.prosrc, l.lanname, format_type(p.prorettype, NULL), p.provolatile FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace JOIN pg_catalog.pg_language l ON l.oid = p.prolang
         WHERE n.nspname = ${text(schema)} AND p.proname = ${text(object.name)} AND oidvectortypes(p.proargtypes) = ${text(object.signature ?? '')}`)
      if (!row) throw new DbError(`${object.name} no longer exists.`, { code: 'NOT_FOUND' })
      return `CREATE OR REPLACE FUNCTION ${name}(${object.signature ?? ''})\nRETURNS ${row[2]}\n${{ i: 'IMMUTABLE', s: 'STABLE' }[row[3] ?? ''] ?? 'VOLATILE'}\nAS $$${row[0]}$$ LANGUAGE ${quoteIdent(row[1]!, 'redshift').replace(/^"(\w+)"$/, '$1')};`
    }
    const body = await this.shown(`SHOW VIEW ${name}`)
    if (/^\s*create\b/i.test(body)) return body
    return `CREATE ${object.kind === 'materialized view' ? 'MATERIALIZED' : 'OR REPLACE'} VIEW ${name} AS\n${body}`
  }

  async processes(): Promise<ServerProcess[]> {
    const rows = await this.read(`SELECT session_id, username, database_name, status, DATEDIFF(second, start_time, GETDATE()), query_text, query_priority FROM sys_query_history WHERE status IN ('planning', 'queued', 'running', 'returning') AND session_id <> pg_backend_pid() ORDER BY start_time`)
    return rows.map(([id, user, database, status, seconds, sql, app]) => ({
      id: id!, user: user?.trim() ?? '', from: '', database: database?.trim() ?? '', app: app?.trim() ?? '', state: 'running', detail: status?.trim() === 'running' ? '' : (status?.trim() ?? ''), seconds: Math.max(0, Number(seconds ?? 0)), sql: sql?.trim() ?? '', blockedBy: [],
    }))
  }
  async stopProcess({ id }: ServerProcess, what: 'query' | 'connection'): Promise<void> {
    await this.read(`SELECT ${what === 'query' ? 'pg_cancel_backend' : 'pg_terminate_backend'}(${Math.trunc(Number(id))})`)
  }

  private async shown(sql: string): Promise<string> {
    const rows = await this.read(sql)
    if (!rows.length) throw new DbError('The server did not show how this is defined.', { code: 'NOT_FOUND' })
    return rows.map((r) => r[0] ?? '').join('\n')
  }
}
