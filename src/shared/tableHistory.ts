/**
 * Keeps every change of a table in the database itself: triggers write the row before and after into one table of its schema.
 * So it also sees what other programs change, and it goes on while the app is closed.
 */
import { literal, qualified, quoteIdent } from './sql'
import type { Cell, Engine, RowChange, TableColumn, TableDetail } from './types'
import { isClipped } from './types'

export type HistoryEngine = 'mysql' | 'postgres' | 'mssql' | 'sqlite'
export const canKeepHistory = (engine: Engine | undefined): engine is HistoryEngine => engine === 'mysql' || engine === 'postgres' || engine === 'mssql' || engine === 'sqlite'

/** The table in which the changes of all tables of a schema are kept. */
export const HISTORY_TABLE = 'storelight_history'
/** How many changes are read at once. */
export const CHANGES_AT_ONCE = 200

const text = (value: string, engine: Engine): string => literal(value, 'text', engine)
/** Short and the same each time, because names of triggers have a limit and are shared in a schema. */
function short(name: string): string {
  let h = 0x811c9dc5
  for (const c of name) h = Math.imul(h ^ c.codePointAt(0)!, 16777619) >>> 0
  return h.toString(16).padStart(8, '0')
}
const PREFIX = 'storelight_h_'
/** The names of the triggers of a table. PostgreSQL and SQL Server need one for all three kinds of change. */
export function triggerNames(table: string, engine: HistoryEngine): string[] {
  const base = `${PREFIX}${table.replace(/[^\w]/g, '').slice(0, 30)}_${short(table)}`
  return engine === 'mysql' || engine === 'sqlite' ? ['i', 'u', 'd'].map((k) => `${base}_${k}`) : [base]
}

/** Long binary values would make every change heavy, so they are not kept. */
export const isLeftOut = (c: TableColumn, engine: HistoryEngine): boolean =>
  engine === 'mssql' ? /^(?:image|text|ntext|xml|geography|geometry|hierarchyid|sql_variant|timestamp|rowversion)\b|^varbinary\s*\(\s*max/i.test(c.type) || (c.kind === 'binary' && /max/i.test(c.type))
    : engine === 'mysql' ? /^(?:tiny|medium|long)?blob\b|^(?:geometry|point|linestring|polygon|multi\w+|geom\w*|vector)\b/i.test(c.type)
      : engine === 'postgres' ? /^bytea\b/i.test(c.type)
        : /blob/i.test(c.type) || c.kind === 'binary'

/** One value as text, written so that it can be put back exactly. */
function asKept(ref: string, c: TableColumn, engine: HistoryEngine): string {
  if (engine === 'mysql') {
    if (/^(?:var)?binary\b/i.test(c.type)) return `CONCAT('0x', HEX(${ref}))`
    if (/^bit\b/i.test(c.type)) return `CAST(${ref} + 0 AS CHAR)`
    // Shown as this app reads it, whatever time zone the program that changed it uses.
    if (/^timestamp\b/i.test(c.type)) return `CAST(CONVERT_TZ(${ref}, @@session.time_zone, @@global.time_zone) AS CHAR)`
    // As text it would lose its last digits.
    if (/^float\b/i.test(c.type)) return `CAST(${ref} + 0E0 AS CHAR)`
    return `CAST(${ref} AS CHAR)`
  }
  if (engine === 'mssql') {
    if (/^(?:var)?binary\b/i.test(c.type)) return `CONVERT(nvarchar(max), ${ref}, 1)`
    if (/^(?:float|real)\b/i.test(c.type)) return `CONVERT(nvarchar(100), ${ref}, 3)`
    if (/^(?:small)?money\b/i.test(c.type)) return `CONVERT(nvarchar(100), ${ref}, 2)`
    if (c.kind === 'temporal') return `CONVERT(nvarchar(100), ${ref}, 121)`
    return `CONVERT(nvarchar(max), ${ref})`
  }
  return `CASE typeof(${ref}) WHEN 'blob' THEN '0x' || hex(${ref}) WHEN 'real' THEN CASE WHEN CAST(CAST(${ref} AS TEXT) AS REAL) = ${ref} THEN CAST(${ref} AS TEXT) ELSE printf('%!.17g', ${ref}) END ELSE CAST(${ref} AS TEXT) END`
}
const keyOf = (row: string, d: TableDetail, engine: HistoryEngine): string => {
  const of = (n: string): string => (row ? `${row}.` : '') + quoteIdent(n, engine)
  const parts = d.rowKey.map((n) => asKept(of(n), d.columns.find((c) => c.name === n)!, engine))
  if (engine === 'mysql') return `LEFT(CONCAT_WS('|', ${parts.join(', ')}), 400)`
  if (engine === 'mssql') return `LEFT(CONCAT(${parts.join(", N'|', ")}${parts.length === 1 ? ", N''" : ''}), 400)`
  return parts.join(" || '|' || ")
}

export function historyProblem(d: TableDetail, engine: HistoryEngine): string | null {
  if (d.kind !== 'table') return 'Only the changes of a table can be kept.'
  if (d.name.toLowerCase() === HISTORY_TABLE) return 'This is the table that holds the history.'
  if (!d.rowKey.length) return `${d.name} has no primary key, so its rows cannot be told apart. Add one first.`
  if (d.rowKey.some((n) => isLeftOut(d.columns.find((c) => c.name === n)!, engine))) return `The key of ${d.name} is a kind of value that cannot be kept.`
  // SQLite takes so many values in one call.
  if (engine === 'sqlite' && d.columns.length > 60) return `${d.name} has more than 60 columns, which is too many for SQLite to keep.`
  return null
}

/** The table and the triggers. It can run again after the columns of the table changed. */
export function keepSql(d: TableDetail, engine: HistoryEngine): string[] {
  const problem = historyProblem(d, engine)
  if (problem) throw new Error(problem)
  const history = qualified(d.schema, HISTORY_TABLE, engine)
  const table = qualified(d.schema, d.name, engine)
  const kept = d.columns.filter((c) => !isLeftOut(c, engine))
  const name = text(d.name, engine)
  const names = triggerNames(d.name, engine).map((t) => (engine === 'postgres' ? quoteIdent(t, engine) : qualified(d.schema, t, engine)))

  if (engine === 'postgres') {
    const left = d.columns.filter((c) => isLeftOut(c, engine))
    const fn = qualified(d.schema, triggerNames(d.name, engine)[0]!, engine)
    // By name and from JSON, so that the table can still be written to after a column was renamed or removed.
    const row = (r: string): string => `(SELECT pg_catalog.jsonb_object_agg(key, value) FROM pg_catalog.json_each_text(pg_catalog.row_to_json(${r}))${left.length ? ` WHERE key NOT IN (${left.map((c) => text(c.name, engine)).join(', ')})` : ''})`
    const key = `pg_catalog.concat_ws('|', ${d.rowKey.map((k) => `kept OPERATOR(pg_catalog.->>) ${text(k, engine)}`).join(', ')})`
    return [
      `CREATE TABLE IF NOT EXISTS ${history} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), at timestamptz NOT NULL DEFAULT clock_timestamp(), who text, app text, table_name text NOT NULL, what text NOT NULL, row_key text, before_row jsonb, after_row jsonb)`,
      `CREATE INDEX IF NOT EXISTS storelight_history_by_row ON ${history} (table_name, row_key, at)`,
      `CREATE INDEX IF NOT EXISTS storelight_history_by_time ON ${history} (table_name, at)`,
      `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $storelight$
DECLARE
  old_row jsonb;
  new_row jsonb;
  kept jsonb;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO ${history} (who, app, table_name, what) VALUES (session_user, current_setting('application_name', true), ${name}, 'empty');
    RETURN NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN old_row := ${row('OLD')}; END IF;
  IF TG_OP <> 'DELETE' THEN new_row := ${row('NEW')}; END IF;
  IF TG_OP = 'UPDATE' AND old_row = new_row THEN RETURN NULL; END IF;
  kept := coalesce(new_row, old_row);
  INSERT INTO ${history} (who, app, table_name, what, row_key, before_row, after_row)
  VALUES (session_user, current_setting('application_name', true), ${name}, lower(TG_OP), ${key}, old_row, new_row);
  RETURN NULL;
END
$storelight$`,
      `REVOKE ALL ON FUNCTION ${fn}() FROM PUBLIC`,
      `DROP TRIGGER IF EXISTS ${names[0]!} ON ${table}`,
      `CREATE TRIGGER ${names[0]!} AFTER INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      `DROP TRIGGER IF EXISTS ${quoteIdent(`${triggerNames(d.name, engine)[0]!}_t`, engine)} ON ${table}`,
      `CREATE TRIGGER ${quoteIdent(`${triggerNames(d.name, engine)[0]!}_t`, engine)} AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION ${fn}()`,
    ]
  }

  if (engine === 'mssql') {
    const row = (r: string): string => `(SELECT ${kept.map((c) => `${asKept(`${r}.${quoteIdent(c.name, engine)}`, c, engine)} AS ${quoteIdent(c.name, engine)}`).join(', ')} FOR JSON PATH, INCLUDE_NULL_VALUES, WITHOUT_ARRAY_WRAPPER)`
    const first = quoteIdent(d.rowKey[0]!, engine)
    return [
      `IF OBJECT_ID(${text(history, engine)}, N'U') IS NULL CREATE TABLE ${history} (id uniqueidentifier NOT NULL DEFAULT NEWSEQUENTIALID() PRIMARY KEY NONCLUSTERED, at datetimeoffset(7) NOT NULL DEFAULT SYSDATETIMEOFFSET(), who nvarchar(256), app nvarchar(256), table_name nvarchar(128) NOT NULL, what nvarchar(10) NOT NULL, row_key nvarchar(400), before_row nvarchar(max), after_row nvarchar(max), INDEX storelight_history_by_time CLUSTERED (table_name, at), INDEX storelight_history_by_row NONCLUSTERED (row_key))`,
      `CREATE OR ALTER TRIGGER ${names[0]!} ON ${table} AFTER INSERT, UPDATE, DELETE AS
BEGIN
  SET NOCOUNT ON;
  INSERT INTO ${history} (who, app, table_name, what, row_key, before_row, after_row)
  SELECT ORIGINAL_LOGIN(), APP_NAME(), ${name}, x.* FROM (SELECT CASE WHEN o.${first} IS NULL THEN N'insert' WHEN n.${first} IS NULL THEN N'delete' ELSE N'update' END AS what,
    CASE WHEN n.${first} IS NULL THEN ${keyOf('o', d, engine)} ELSE ${keyOf('n', d, engine)} END AS row_key,
    CASE WHEN o.${first} IS NOT NULL THEN ${row('o')} END AS before_row,
    CASE WHEN n.${first} IS NOT NULL THEN ${row('n')} END AS after_row
  FROM inserted n FULL JOIN deleted o ON ${d.rowKey.map((k) => `n.${quoteIdent(k, engine)} = o.${quoteIdent(k, engine)}`).join(' AND ')}) x
  WHERE x.what <> N'update' OR x.before_row <> x.after_row COLLATE Latin1_General_BIN2;
END`,
    ]
  }

  const mysql = engine === 'mysql'
  const row = (r: string): string => `${mysql ? 'JSON_OBJECT' : 'json_object'}(${kept.map((c) => `${text(c.name, engine)}, ${asKept(`${r}.${quoteIdent(c.name, engine)}`, c, engine)}`).join(', ')})`
  const insert = (what: string, before: string, after: string, r: string): string => mysql
    ? `INSERT INTO ${history} (who, table_name, what, row_key, before_row, after_row) VALUES (USER(), ${name}, '${what}', ${keyOf(r, d, engine)}, ${before}, ${after})`
    : `INSERT INTO ${quoteIdent(HISTORY_TABLE, engine)} (table_name, what, row_key, before_row, after_row) SELECT ${name}, '${what}', ${keyOf(r, d, engine)}, ${before}, ${after}`
  const kinds = [['INSERT', 'insert', 'NULL', row('NEW'), 'NEW'], ['UPDATE', 'update', row('OLD'), row('NEW'), 'NEW'], ['DELETE', 'delete', row('OLD'), 'NULL', 'OLD']] as const
  const changed = kept.map((c) => (mysql ? `NOT (OLD.${quoteIdent(c.name, engine)} <=> NEW.${quoteIdent(c.name, engine)})` : `OLD.${quoteIdent(c.name, engine)} IS NOT NEW.${quoteIdent(c.name, engine)}`)).join(' OR ')
  return [
    mysql
      ? `CREATE TABLE IF NOT EXISTS ${history} (id bigint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY, at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6), who varchar(288), table_name varchar(64) NOT NULL, what varchar(10) NOT NULL, row_key varchar(400), before_row json, after_row json, KEY by_row (table_name, row_key), KEY by_time (table_name, at)) DEFAULT CHARSET = utf8mb4`
      : `CREATE TABLE IF NOT EXISTS ${history} (id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')), who TEXT, table_name TEXT NOT NULL, what TEXT NOT NULL, row_key TEXT, before_row TEXT, after_row TEXT)`,
    ...(mysql ? [] : [`CREATE INDEX IF NOT EXISTS ${qualified(d.schema, 'storelight_history_by_row', engine)} ON ${quoteIdent(HISTORY_TABLE, engine)} (table_name, row_key)`]),
    ...kinds.flatMap(([event, what, before, after, r], i) => [
      `DROP TRIGGER IF EXISTS ${names[i]!}`,
      mysql
        ? `CREATE TRIGGER ${names[i]!} AFTER ${event} ON ${table} FOR EACH ROW ${event === 'UPDATE' ? `BEGIN IF ${changed} THEN ${insert(what, before, after, r)}; END IF; END` : insert(what, before, after, r)}`
        : `CREATE TRIGGER ${names[i]!} AFTER ${event} ON ${quoteIdent(d.name, engine)} FOR EACH ROW ${event === 'UPDATE' ? `WHEN ${changed} ` : ''}BEGIN ${insert(what, before, after, r)}; END`,
    ]),
  ]
}

/** Takes the triggers away. What was kept so far stays until it is deleted. */
export function stopSql(schema: string, table: string, engine: HistoryEngine, found?: string[]): string[] {
  const names = found ?? triggerNames(table, engine)
  if (engine !== 'postgres') return names.map((t) => `DROP TRIGGER IF EXISTS ${qualified(schema, t, engine)}`)
  const on = qualified(schema, table, engine)
  return names.filter((n) => !n.endsWith('_t')).flatMap((n) => [`DROP TRIGGER IF EXISTS ${quoteIdent(n, engine)} ON ${on}`, `DROP TRIGGER IF EXISTS ${quoteIdent(`${n}_t`, engine)} ON ${on}`, `DROP FUNCTION IF EXISTS ${qualified(schema, n, engine)}()`])
}

/** Makes the triggers again after the table changed. With its former name, what was kept so far goes along to the new one. */
export function renewSql(d: TableDetail, engine: HistoryEngine, found: string[], former?: string): string[] {
  return [
    ...stopSql(d.schema, d.name, engine, found), ...keepSql(d, engine),
    ...(former && former !== d.name ? [`UPDATE ${qualified(d.schema, HISTORY_TABLE, engine)} SET table_name = ${text(d.name, engine)} WHERE table_name = ${text(former, engine)}`] : []),
  ]
}

/** One row for each trigger of this table, with its text. */
export function lookSql(schema: string, table: string, engine: HistoryEngine): string {
  // By how they begin, because they keep their names when the table is renamed.
  const names = `${text(PREFIX.replaceAll('_', '!_') + '%', engine)} ESCAPE '!'`
  if (engine === 'postgres') return `SELECT t.tgname, p.prosrc FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid WHERE n.nspname = ${text(schema, engine)} AND c.relname = ${text(table, engine)} AND t.tgname LIKE ${names}`
  if (engine === 'mssql') return `SELECT t.name, OBJECT_DEFINITION(t.object_id) FROM sys.triggers t WHERE t.parent_id = OBJECT_ID(${text(qualified(schema, table, engine), engine)}) AND t.name LIKE ${names}`
  if (engine === 'mysql') return `SELECT TRIGGER_NAME, ACTION_STATEMENT FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ${text(schema, engine)} AND EVENT_OBJECT_TABLE = ${text(table, engine)} AND TRIGGER_NAME LIKE ${names}`
  return `SELECT name, sql FROM ${qualified(schema, 'sqlite_master', engine)} WHERE type = 'trigger' AND tbl_name = ${text(table, engine)} AND name LIKE ${names}`
}

/** Whether the triggers still fit the table. Only PostgreSQL takes new and renamed columns by itself. */
export function historyState(found: (string | null)[][], d: TableDetail, engine: HistoryEngine): 'off' | 'on' | 'old' {
  if (!found.length) return 'off'
  const names = triggerNames(d.name, engine)
  if (names.some((n) => !found.some((f) => f[0] === n))) return 'old'
  if (engine === 'postgres') return d.rowKey.every((k) => found[0]![1]?.includes(`->>) ${text(k, engine)}`)) ? 'on' : 'old'
  // As it would be made now. Servers keep the text as it was sent, apart from what stands before it.
  const now = keepSql(d, engine).filter((s) => /^CREATE (?:OR ALTER )?TRIGGER/.test(s))
  const tight = (s: string): string => s.replace(/\s+/g, '')
  const row = (s: string): string => tight(/(?:JSON_OBJECT|json_object)\([\s\S]*/.exec(s)?.[0] ?? s.slice(s.search(/\bAS\s+BEGIN/)))
  const texts = found.map((f) => row(f[1] ?? ''))
  return now.every((s) => texts.some((t) => t === row(s))) ? 'on' : 'old'
}

export interface HistoryFilter {
  /** The row with this key. */
  key?: Record<string, string>
  who?: string
  what?: string
  /** Before this change, to read further. */
  before?: string
}
const timeText = (engine: HistoryEngine): string =>
  engine === 'postgres' ? `to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` : engine === 'mssql' ? `CONVERT(nvarchar(40), SWITCHOFFSET(at, 0), 126)` : engine === 'mysql' ? `DATE_FORMAT(CONVERT_TZ(at, @@session.time_zone, '+00:00'), '%Y-%m-%dT%H:%i:%s.%fZ')` : `replace(at, ' ', 'T') || 'Z'`

/** The changes, newest first. */
export function changesSql(d: TableDetail, filter: HistoryFilter, engine: HistoryEngine, skip = 0): string {
  const where = [`table_name = ${text(d.name, engine)}`]
  if (filter.key) where.push(`row_key = ${text(keyText(filter.key, d, engine), engine)}`)
  if (filter.who) where.push(`who = ${text(filter.who, engine)}`)
  if (filter.what) where.push(`what = ${text(filter.what, engine)}`)
  const app = engine === 'postgres' || engine === 'mssql' ? 'app' : 'NULL'
  const json = (c: string): string => (engine === 'postgres' ? `${c}::text` : c)
  return `SELECT ${engine === 'mysql' ? 'CAST(id AS CHAR)' : engine === 'postgres' ? 'id::text' : engine === 'mssql' ? 'CONVERT(nvarchar(40), id)' : 'id'}, ${timeText(engine)}, who, ${app}, what, row_key, ${json('before_row')}, ${json('after_row')} FROM ${qualified(d.schema, HISTORY_TABLE, engine)} WHERE ${where.join(' AND ')} ORDER BY at DESC, id DESC ${engine === 'mssql' ? `OFFSET ${skip} ROWS FETCH NEXT ${CHANGES_AT_ONCE} ROWS ONLY` : `LIMIT ${CHANGES_AT_ONCE} OFFSET ${skip}`}`
}
/** The key of a row as the triggers write it. */
export const keyText = (key: Record<string, string>, d: TableDetail, engine: HistoryEngine): string => {
  const all = d.rowKey.map((n) => (engine === 'postgres' && d.columns.find((c) => c.name === n)?.kind === 'temporal' ? (key[n] ?? '').replace(' ', 'T') : key[n] ?? '')).join('|')
  return engine === 'mysql' || engine === 'mssql' ? all.slice(0, 400) : all
}

export type KeptRow = Record<string, string | null>
export interface KeptChange {
  id: string
  /** In UTC. */
  at: string
  who: string | null
  app: string | null
  what: 'insert' | 'update' | 'delete' | 'empty'
  key: string
  before: KeptRow | null
  after: KeptRow | null
}
function readRow(cell: Cell | undefined): KeptRow | null {
  if (cell === null || cell === undefined || isClipped(cell)) return null
  try {
    const row: unknown = JSON.parse(cell)
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? null : typeof v === 'string' ? v : JSON.stringify(v)]))
  } catch { return null }
}
const plain = (cell: Cell | undefined): string | null => (cell === null || cell === undefined ? null : isClipped(cell) ? cell.preview : cell)
export const readChange = (row: Cell[]): KeptChange => ({
  id: plain(row[0]) ?? '', at: plain(row[1]) ?? '', who: plain(row[2]), app: plain(row[3]) || null, what: (plain(row[4]) ?? 'update') as KeptChange['what'], key: plain(row[5]) ?? '', before: readRow(row[6]), after: readRow(row[7]),
})

/** The columns that a change touched, in the order of the table. */
export function touched(change: KeptChange, columns: string[]): { column: string; from: string | null; to: string | null }[] {
  const names = [...new Set([...columns, ...Object.keys(change.before ?? {}), ...Object.keys(change.after ?? {})])]
  return names.flatMap((column) => {
    const from = change.before?.[column] ?? null
    const to = change.after?.[column] ?? null
    if (from === to && change.what === 'update') return []
    return (change.before && column in change.before) || (change.after && column in change.after) ? [{ column, from, to }] : []
  })
}

/** A time from PostgreSQL is written as in JSON, and lists too. */
function toPut(value: string | null, c: TableColumn, engine: HistoryEngine): string | null {
  if (value === null || engine !== 'postgres') return value
  if (/\[\]$|^_/.test(c.type)) {
    const list = JSON.parse(value) as unknown
    const write = (v: unknown): string => (Array.isArray(v) ? `{${v.map(write).join(',')}}` : v === null ? 'NULL' : `"${(typeof v === 'string' ? v : JSON.stringify(v)).replace(/["\\]/g, '\\$&')}"`)
    return write(list)
  }
  return value
}

/** What puts the row back as it was before a change. The values of now are compared, so a later change is not lost. */
export function putBack(change: KeptChange, d: TableDetail, engine: HistoryEngine): { change: RowChange } | { problem: string } {
  const column = (n: string): TableColumn | undefined => d.columns.find((c) => c.name === n)
  const usable = (n: string): boolean => { const c = column(n); return c !== undefined && (!c.generated || c.autoIncrement) && !isLeftOut(c, engine) }
  const key = (row: KeptRow): Record<string, string> | null => (d.rowKey.every((k) => typeof row[k] === 'string') ? Object.fromEntries(d.rowKey.map((k) => [k, row[k]!])) : null)
  if (change.what === 'empty') return { problem: 'The whole table was emptied, and its rows were not kept then.' }
  if (change.what === 'insert') {
    const own = change.after && key(change.after)
    return own ? { change: { type: 'delete', key: own } } : { problem: 'The key of this row was not kept.' }
  }
  if (!change.before) return { problem: 'The row was too long to be read here.' }
  if (change.what === 'delete') {
    const names = Object.keys(change.before).filter(usable)
    if (d.columns.some((c) => !c.nullable && c.default === null && !c.generated && !c.autoIncrement && !names.includes(c.name))) return { problem: 'The row had a value that is not kept, and the table does not allow it to be empty.' }
    return { change: { type: 'insert', values: Object.fromEntries(names.map((n) => [n, toPut(change.before![n]!, column(n)!, engine)])) } }
  }
  const now = change.after && key(change.after)
  if (!now) return { problem: 'The key of this row was not kept.' }
  const set = touched(change, []).filter((t) => usable(t.column))
  if (!set.length) return { problem: 'The columns that changed are not in the table any more.' }
  return { change: { type: 'update', key: now, set: Object.fromEntries(set.map((t) => [t.column, toPut(t.from, column(t.column)!, engine)])), before: Object.fromEntries(set.map((t) => [t.column, toPut(t.to, column(t.column)!, engine)])) } }
}

/** Deletes what is older than some days, or all of it for this table. */
export function forgetSql(schema: string, table: string, engine: HistoryEngine, days: number | null): string {
  const old = days === null ? '' : engine === 'postgres' ? ` AND at < now() - interval '${days} days'` : engine === 'mssql' ? ` AND at < DATEADD(day, -${days}, SYSDATETIMEOFFSET())` : engine === 'mysql' ? ` AND at < NOW() - INTERVAL ${days} DAY` : ` AND at < strftime('%Y-%m-%d %H:%M:%f', 'now', '-${days} days')`
  return `DELETE FROM ${qualified(schema, HISTORY_TABLE, engine)} WHERE table_name = ${text(table, engine)}${old}`
}
