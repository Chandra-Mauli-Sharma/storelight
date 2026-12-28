import type { CheckIndex, CheckReport } from '../shared/checkup'
import { literal } from '../shared/sql'
import { isClipped, type Engine } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'

type Row = (string | null)[]
async function rows(session: DbSession, sql: string): Promise<Row[]> {
  const [set] = await session.execute(sql, { maxRows: 100_000 })
  return (set?.rows ?? []).map((r) => r.map((c) => (isClipped(c) ? c.preview : c)))
}
/** For what needs a right or a feature that not every server gives. The rest is still useful without it. */
async function optional(session: DbSession, sql: string): Promise<Row[]> {
  try { return await rows(session, sql) } catch (error) {
    if (!session.alive) throw error
    return []
  }
}
const yes = (cell: string | null | undefined): boolean => cell === '1' || cell === 't' || cell === 'true'
const number = (cell: string | null | undefined): number | null => (cell === null || cell === undefined || cell === '' ? null : Number(cell))
/** Column names come as JSON, because a name can hold any character. */
const names = (cell: string | null | undefined): string[] => (JSON.parse(cell || '[]') as (string | null)[]).map((c) => c ?? '(expression)')

/** Reads what the server knows about the tables and indexes of a schema. It reads no rows of the tables themselves. */
export function checkUp(session: DbSession, engine: Engine, schema: string): Promise<CheckReport> {
  if (engine === 'postgres') return postgres(session, schema)
  if (engine === 'mssql') return mssql(session, schema)
  if (engine === 'mysql') return mysql(session, schema)
  if (engine === 'sqlite') return sqlite(session)
  if (engine === 'duckdb') return duckdb(session, schema)
  if (engine === 'oracle') return oracle(session, schema)
  throw new DbError('A check-up works for MySQL, MariaDB, PostgreSQL, SQL Server, SQLite and DuckDB.')
}

async function mysql(session: DbSession, schema: string): Promise<CheckReport> {
  const at = literal(schema, 'text', 'mysql')
  // MySQL 8 otherwise answers with numbers that are up to a day old. MariaDB does not know this setting.
  await optional(session, 'SET SESSION information_schema_stats_expiry = 0')
  const tables = await rows(session, `SELECT TABLE_NAME, ENGINE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH, AUTO_INCREMENT, CREATE_OPTIONS LIKE '%partitioned%' FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${at} AND TABLE_TYPE IN ('BASE TABLE', 'SYSTEM VERSIONED')`)
  const parts = await rows(session, `SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SUB_PART, COLLATION, INDEX_TYPE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ${at} ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`)
  const place = (table: string | null, index: string | null): string => JSON.stringify([table, index])
  const sizes = new Map((await optional(session, `SELECT table_name, index_name, stat_value * @@innodb_page_size FROM mysql.innodb_index_stats WHERE database_name = ${at} AND stat_name = 'size'`)).map((r) => [place(r[0]!, r[1]!), number(r[2])]))
  const counts = yes((await optional(session, 'SELECT @@performance_schema'))[0]?.[0])
  const uses = new Map(!counts ? [] : (await optional(session, `SELECT OBJECT_NAME, INDEX_NAME, COUNT_STAR FROM performance_schema.table_io_waits_summary_by_index_usage WHERE OBJECT_SCHEMA = ${at} AND INDEX_NAME IS NOT NULL`)).map((r) => [place(r[0]!, r[1]!), number(r[2])]))
  const uptime = uses.size ? (await optional(session, "SHOW GLOBAL STATUS LIKE 'Uptime'"))[0]?.[1] : null
  const indexes = [...Map.groupBy(parts, (r) => place(r[0]!, r[1]!)).entries()].map(([key, columns]): CheckIndex => {
    const [table, name, repeats, , , , type] = columns[0]!
    const finds = type === 'BTREE' && columns.every((c) => c[3] !== null)
    return {
      table: table!, name: name!, columns: columns.map((c) => c[3] ?? '(expression)'), primary: name === 'PRIMARY', unique: repeats === '0', needed: false,
      finds, plain: finds && columns.every((c) => c[4] === null && c[5] !== 'D'), bytes: sizes.get(key) ?? null, uses: uses.get(key) ?? null,
    }
  })
  const keys = await rows(session, `SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = ${at} AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`)
  const next = new Map(tables.map((t) => [t[0], t[4]]))
  return {
    tables: tables.map((t) => ({
      name: t[0]!, rows: number(t[2]), bytes: number(t[3]), hasKey: indexes.some((i) => i.table === t[0] && i.primary), ...(yes(t[5]) ? { partitioned: true } : {}),
      ...(/^(?:MyISAM|Aria)$/i.test(t[1] ?? '') ? { storage: t[1]! } : {}),
    })),
    indexes,
    keys: [...Map.groupBy(keys, (r) => place(r[0]!, r[1]!)).values()].map((k) => ({ table: k[0]![0]!, columns: k.map((r) => r[2]!), refTable: k[0]![3]! })),
    counters: (await rows(session, `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${at} AND EXTRA LIKE '%auto_increment%'`)).flatMap((c) => {
      const to = next.get(c[0]!)
      return to ? [{ table: c[0]!, column: c[1]!, type: c[2]!, last: String(BigInt(to) - 1n) }] : []
    }),
    since: uptime ? new Date(Date.now() - Number(uptime) * 1000).toISOString() : null,
  }
}

async function postgres(session: DbSession, schema: string): Promise<CheckReport> {
  const at = `(SELECT oid FROM pg_catalog.pg_namespace WHERE nspname = ${literal(schema, 'text', 'postgres')})`
  // Tables of extensions and single partitions are not for the person to change.
  const own = `c.relnamespace = ${at} AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')`
  const tables = await rows(session,
    `SELECT c.relname, CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, CASE WHEN c.relkind = 'r' THEN pg_catalog.pg_total_relation_size(c.oid) END,
       EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisprimary), c.relkind = 'p', s.n_dead_tup, s.n_live_tup
     FROM pg_catalog.pg_class c LEFT JOIN pg_catalog.pg_stat_all_tables s ON s.relid = c.oid WHERE ${own}`)
  const indexes = await rows(session,
    `SELECT c.relname, x.relname, (SELECT json_agg(CASE WHEN i.indkey[k - 1] = 0 THEN NULL ELSE a.attname END ORDER BY k) FROM generate_series(1, i.indnkeyatts) k LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[k - 1])::text,
       i.indisprimary, i.indisunique, i.indisreplident OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = x.oid),
       i.indpred IS NULL AND m.amname IN ('btree', 'hash'),
       i.indpred IS NULL AND i.indexprs IS NULL AND m.amname = 'btree' AND i.indnkeyatts = i.indnatts AND 0 = ALL (i.indoption::int2[]) AND pg_catalog.pg_get_indexdef(x.oid) NOT LIKE '%NULLS NOT DISTINCT%'
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_opclass o WHERE o.oid = ANY (i.indclass::oid[]) AND NOT o.opcdefault)
         AND NOT EXISTS (SELECT 1 FROM generate_series(1, i.indnkeyatts) k JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[k - 1] WHERE a.attcollation <> i.indcollation[k - 1]),
       CASE WHEN x.relkind = 'i' THEN pg_catalog.pg_relation_size(x.oid) END, CASE WHEN x.relkind = 'i' THEN s.idx_scan END, x.relkind = 'i' AND NOT i.indisvalid
     FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indrelid JOIN pg_catalog.pg_class x ON x.oid = i.indexrelid JOIN pg_catalog.pg_am m ON m.oid = x.relam
       LEFT JOIN pg_catalog.pg_stat_all_indexes s ON s.indexrelid = x.oid WHERE ${own}`)
  const keys = await rows(session,
    `SELECT c.relname, (SELECT json_agg(a.attname ORDER BY k.n) FROM unnest(f.conkey) WITH ORDINALITY k (num, n) JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.num)::text, r.relname
     FROM pg_catalog.pg_constraint f JOIN pg_catalog.pg_class c ON c.oid = f.conrelid JOIN pg_catalog.pg_class r ON r.oid = f.confrelid WHERE f.contype = 'f' AND ${own} ORDER BY f.conname`)
  const counters = await optional(session,
    `SELECT c.relname, a.attname, pg_catalog.format_type(a.atttypid, NULL), q.last_value FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_class s ON s.oid = d.objid AND s.relkind = 'S' JOIN pg_catalog.pg_class c ON c.oid = d.refobjid
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid JOIN pg_catalog.pg_namespace sn ON sn.oid = s.relnamespace JOIN pg_catalog.pg_sequences q ON q.schemaname = sn.nspname AND q.sequencename = s.relname
     WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.deptype IN ('a', 'i') AND q.last_value IS NOT NULL AND ${own}`)
  const since = (await optional(session, `SELECT to_char(coalesce(stats_reset, pg_catalog.pg_postmaster_start_time()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), stats_reset IS NULL FROM pg_catalog.pg_stat_database WHERE datname = pg_catalog.current_database()`))[0]
  return {
    // The live count follows changes, and the other one only the last ANALYZE.
    tables: tables.map((t) => ({ name: t[0]!, rows: number(t[1]) ?? number(t[6]), bytes: number(t[2]), hasKey: yes(t[3]), ...(yes(t[4]) ? { partitioned: true } : {}), ...(t[5] ? { dead: Number(t[5]) } : {}) })),
    indexes: indexes.map((i) => ({
      table: i[0]!, name: i[1]!, columns: names(i[2]), primary: yes(i[3]), unique: yes(i[4]), needed: yes(i[5]), finds: yes(i[6]), plain: yes(i[7]), bytes: number(i[8]), uses: number(i[9]), ...(yes(i[10]) ? { broken: true } : {}),
    })),
    keys: keys.map((k) => ({ table: k[0]!, columns: names(k[1]), refTable: k[2]! })),
    counters: counters.map((c) => ({ table: c[0]!, column: c[1]!, type: c[2]!, last: c[3]! })),
    // Counts survive a normal restart, so without a reset it is only known that they are older than the server's start.
    since: since && !yes(since[1]) ? since[0]! : null,
  }
}

async function mssql(session: DbSession, schema: string): Promise<CheckReport> {
  const own = `t.schema_id = SCHEMA_ID(${literal(schema, 'text', 'mssql')}) AND t.is_ms_shipped = 0`
  const tables = await rows(session,
    `SELECT t.name, (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)),
       (SELECT SUM(a.total_pages) * 8192 FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id WHERE p.object_id = t.object_id), OBJECTPROPERTY(t.object_id, 'TableHasPrimaryKey')
     FROM sys.tables t WHERE ${own}`)
  const parts = (used: boolean): string =>
    `SELECT t.name, i.name, c.name, i.is_primary_key, i.is_unique, CASE WHEN i.is_unique_constraint = 1 OR i.type = 1 OR EXISTS (SELECT 1 FROM sys.foreign_keys f WHERE f.referenced_object_id = i.object_id AND f.key_index_id = i.index_id) THEN 1 ELSE 0 END,
       CASE WHEN i.type IN (1, 2) AND i.has_filter = 0 AND i.is_disabled = 0 THEN 1 ELSE 0 END,
       CASE WHEN i.type = 2 AND i.has_filter = 0 AND i.is_disabled = 0 AND NOT EXISTS (SELECT 1 FROM sys.index_columns o WHERE o.object_id = i.object_id AND o.index_id = i.index_id AND (o.is_included_column = 1 OR o.is_descending_key = 1)) THEN 1 ELSE 0 END,
       (SELECT SUM(a.total_pages) * 8192 FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id WHERE p.object_id = i.object_id AND p.index_id = i.index_id),
       ${used ? 'COALESCE(u.user_seeks + u.user_scans + u.user_lookups, 0)' : 'NULL'}
     FROM sys.tables t JOIN sys.indexes i ON i.object_id = t.object_id AND i.type > 0 AND i.is_hypothetical = 0 JOIN sys.index_columns k ON k.object_id = i.object_id AND k.index_id = i.index_id AND k.key_ordinal > 0 JOIN sys.columns c ON c.object_id = k.object_id AND c.column_id = k.column_id
       ${used ? 'LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id = DB_ID() AND u.object_id = i.object_id AND u.index_id = i.index_id' : ''}
     WHERE ${own} ORDER BY t.name, i.name, k.key_ordinal`
  const started = (await optional(session, 'SELECT CONVERT(varchar(30), DATEADD(second, DATEDIFF(second, GETDATE(), GETUTCDATE()), sqlserver_start_time), 126) FROM sys.dm_os_sys_info'))[0]?.[0]
  let found: Row[]
  let counted = Boolean(started)
  try { found = await rows(session, parts(counted)) } catch (error) {
    if (!session.alive || !counted) throw error
    counted = false
    found = await rows(session, parts(false))
  }
  const keys = await rows(session,
    `SELECT t.name, f.name, c.name, OBJECT_NAME(f.referenced_object_id) FROM sys.tables t JOIN sys.foreign_keys f ON f.parent_object_id = t.object_id JOIN sys.foreign_key_columns k ON k.constraint_object_id = f.object_id JOIN sys.columns c ON c.object_id = k.parent_object_id AND c.column_id = k.parent_column_id
     WHERE ${own} ORDER BY t.name, f.name, k.constraint_column_id`)
  const place = (r: Row): string => JSON.stringify([r[0], r[1]])
  return {
    tables: tables.map((t) => ({ name: t[0]!, rows: number(t[1]), bytes: number(t[2]), hasKey: yes(t[3]) })),
    indexes: [...Map.groupBy(found, place).values()].map((all): CheckIndex => {
      const i = all[0]!
      return { table: i[0]!, name: i[1]!, columns: all.map((r) => r[2]!), primary: yes(i[3]), unique: yes(i[4]), needed: yes(i[5]), finds: yes(i[6]), plain: yes(i[7]), bytes: number(i[8]), uses: number(i[9]) }
    }),
    keys: [...Map.groupBy(keys, place).values()].map((k) => ({ table: k[0]![0]!, columns: k.map((r) => r[2]!), refTable: k[0]![3]! })),
    counters: (await rows(session, `SELECT t.name, c.name, TYPE_NAME(c.system_type_id), CAST(c.last_value AS varchar(40)) FROM sys.tables t JOIN sys.identity_columns c ON c.object_id = t.object_id WHERE c.last_value IS NOT NULL AND ${own}`)).map((c) => ({ table: c[0]!, column: c[1]!, type: c[2]!, last: c[3]! })),
    since: counted && started ? `${started.slice(0, 19)}Z` : null,
  }
}

/** Who looked for rows through which index is only shown to those who manage the server, so that is not asked. */
async function oracle(session: DbSession, schema: string): Promise<CheckReport> {
  const owner = literal(schema, 'text', 'oracle')
  const own = (name: string): string => `${name} NOT LIKE 'BIN$%' AND ${name} NOT LIKE 'DR$%' AND ${name} NOT LIKE 'MLOG$%' AND ${name} NOT LIKE 'RUPD$%'`
  const tables = await rows(session,
    `SELECT t.table_name, t.num_rows, t.blocks * 8192, CASE WHEN EXISTS (SELECT 1 FROM all_constraints k WHERE k.owner = t.owner AND k.table_name = t.table_name AND k.constraint_type = 'P') THEN 1 ELSE 0 END, t.partitioned
     FROM all_tables t WHERE t.owner = ${owner} AND t.secondary = 'N' AND t.nested = 'NO' AND t.temporary = 'N' AND NOT EXISTS (SELECT 1 FROM all_mviews m WHERE m.owner = t.owner AND m.mview_name = t.table_name) AND ${own('t.table_name')} ORDER BY t.table_name`)
  const parts = await rows(session,
    `SELECT i.table_name, i.index_name, c.column_name, i.uniqueness, i.index_type, i.status, c.descend, i.leaf_blocks * 8192, (SELECT MIN(k.constraint_type) FROM all_constraints k WHERE k.owner = i.table_owner AND k.table_name = i.table_name AND k.index_name = i.index_name AND k.constraint_type IN ('P', 'U'))
     FROM all_indexes i JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name WHERE i.table_owner = ${owner} AND i.index_type NOT IN ('LOB', 'IOT - TOP', 'DOMAIN') AND ${own('i.table_name')} ORDER BY i.table_name, i.index_name, c.column_position`)
  const keys = await rows(session,
    `SELECT k.table_name, k.constraint_name, a.column_name, r.table_name FROM all_constraints k JOIN all_constraints r ON r.owner = k.r_owner AND r.constraint_name = k.r_constraint_name
     JOIN all_cons_columns a ON a.owner = k.owner AND a.constraint_name = k.constraint_name WHERE k.owner = ${owner} AND k.constraint_type = 'R' ORDER BY k.table_name, k.constraint_name, a.position`)
  const known = new Set(tables.map((t) => t[0]))
  const place = (r: Row): string => JSON.stringify([r[0], r[1]])
  return {
    tables: tables.map((t) => ({ name: t[0]!, rows: number(t[1]), bytes: number(t[2]), hasKey: t[3] === '1', ...(t[4] === 'YES' ? { partitioned: true } : {}) })),
    indexes: [...Map.groupBy(parts, place).values()].filter((all) => known.has(all[0]![0])).map((all): CheckIndex => {
      const i = all[0]!
      const plain = i[4] === 'NORMAL' && all.every((r) => r[6] === 'ASC')
      return {
        table: i[0]!, name: i[1]!, columns: all.map((r) => r[2]!), primary: i[8] === 'P', unique: i[3] === 'UNIQUE', needed: i[8] !== null, finds: /^(?:NORMAL|FUNCTION)/.test(i[4]!), plain,
        bytes: number(i[7]), uses: null, ...(i[5] === 'UNUSABLE' ? { broken: true } : {}),
      }
    }),
    keys: [...Map.groupBy(keys, place).values()].map((all) => ({ table: all[0]![0]!, columns: all.map((r) => r[2]!), refTable: all[0]![3]! })),
    counters: [], since: null,
  }
}

/** DuckDB finds rows by the lowest and highest value of each block, so it needs no index for a foreign key. */
async function duckdb(session: DbSession, schema: string): Promise<CheckReport> {
  const own = `database_name = current_database() AND schema_name = ${literal(schema, 'text', 'duckdb')}`
  const tables = await rows(session, `SELECT table_name, estimated_size, has_primary_key FROM duckdb_tables() WHERE ${own} AND NOT internal`)
  const constraints = await rows(session, `SELECT table_name, constraint_name, to_json(constraint_column_names)::VARCHAR, constraint_type FROM duckdb_constraints() WHERE ${own} AND constraint_type IN ('PRIMARY KEY', 'UNIQUE')`)
  const indexes = await rows(session, `SELECT table_name, index_name, to_json(expressions::VARCHAR[])::VARCHAR, is_unique FROM duckdb_indexes() WHERE ${own}`)
  return {
    tables: tables.map((t) => ({ name: t[0]!, rows: number(t[1]), bytes: null, hasKey: yes(t[2]) })),
    indexes: [
      ...constraints.map((c): CheckIndex => ({ table: c[0]!, name: c[1]!, columns: names(c[2]), primary: c[3] === 'PRIMARY KEY', unique: true, needed: true, finds: true, plain: true, bytes: null, uses: null })),
      ...indexes.map((i): CheckIndex => {
        const columns = names(i[2]).map((c) => c.replace(/^["'](.*)["']$/, '$1'))
        const plain = columns.every((c) => /^[\w ]+$/.test(c))
        return { table: i[0]!, name: i[1]!, columns, primary: false, unique: yes(i[3]), needed: false, finds: plain, plain, bytes: null, uses: null }
      }),
    ],
    keys: [], counters: [], since: null,
  }
}

async function sqlite(session: DbSession): Promise<CheckReport> {
  const own = "FROM pragma_table_list t WHERE t.schema = 'main' AND t.type = 'table' AND t.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND t.name NOT LIKE '\\_cf\\_%' ESCAPE '\\'"
  const tables = await rows(session, `SELECT t.name, (SELECT json_group_array(name) FROM (SELECT c.name FROM pragma_table_info(t.name) c WHERE c.pk > 0 ORDER BY c.pk)) ${own}`)
  const counted = new Map((await optional(session, 'SELECT tbl, max(CAST(stat AS INTEGER)) FROM main.sqlite_stat1 GROUP BY tbl')).map((r) => [r[0], number(r[1])]))
  const parts = await rows(session,
    `SELECT t.name, i.name, x.name, i."unique", i.origin, i.partial, x."desc", x.coll, x.cid FROM (SELECT t.name ${own}) t JOIN pragma_index_list(t.name) i JOIN pragma_index_xinfo(i.name) x WHERE x.key = 1 ORDER BY t.name, i.name, x.seqno`)
  const keys = await rows(session, `SELECT t.name, f.id, f."from", f."table" FROM (SELECT t.name ${own}) t JOIN pragma_foreign_key_list(t.name) f ORDER BY t.name, f.id, f.seq`)
  const place = (r: Row): string => JSON.stringify([r[0], r[1]])
  const indexes = [...Map.groupBy(parts, place).values()].map((all): CheckIndex => {
    const i = all[0]!
    const whole = !yes(i[5])
    return {
      table: i[0]!, name: i[1]!, columns: all.map((r) => r[2] ?? '(expression)'), primary: i[4] === 'pk', unique: yes(i[3]), needed: i[4] !== 'c', finds: whole && all.every((r) => r[2] !== null),
      plain: whole && all.every((r) => r[2] !== null && !yes(r[6]) && r[7] === 'BINARY'), bytes: null, uses: null,
    }
  })
  // The table itself is sorted by a key that is one whole number, and there is no index to list for it.
  for (const [table, key] of tables) if (names(key).length && !indexes.some((i) => i.table === table && i.primary)) indexes.push({ table: table!, name: 'the primary key', columns: names(key), primary: true, unique: true, needed: true, finds: true, plain: false, bytes: null, uses: null })
  return {
    tables: tables.map((t) => ({ name: t[0]!, rows: counted.get(t[0]!) ?? null, bytes: null, hasKey: names(t[1]).length > 0 })),
    indexes,
    keys: [...Map.groupBy(keys, place).values()].map((k) => ({ table: k[0]![0]!, columns: k.map((r) => r[2]!), refTable: k[0]![3]! })),
    counters: [], since: null,
  }
}
