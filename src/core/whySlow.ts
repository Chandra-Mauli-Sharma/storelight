import { literal, quoteIdent } from '../shared/sql'
import { isClipped, type Cell, type Engine, type SlowQuery } from '../shared/types'
import { causesOf, patternOf, type SlowFacts, type SlowReport } from '../shared/whySlow'
import { listProcesses } from './activity'
import type { DbSession } from './driver'
import { slowestQueries } from './slowest'

const SPAN_MS = 4000
const DEEP = 400
type Row = (string | null)[]
type Scan = { schema: string; table: string; times: number | null; rows: number }

const MYSQL_OWN = "('mysql', 'sys', 'performance_schema', 'information_schema')"
/** Schema, table, times it was read from start to end, and rows read that way, since the server began to count. */
const SCANS: Partial<Record<Engine, string>> = {
  mysql: `SELECT OBJECT_SCHEMA, OBJECT_NAME, NULL, COUNT_READ FROM performance_schema.table_io_waits_summary_by_index_usage WHERE INDEX_NAME IS NULL AND COUNT_READ > 0 AND OBJECT_SCHEMA NOT IN ${MYSQL_OWN}`,
  postgres: 'SELECT schemaname, relname, seq_scan, seq_tup_read FROM pg_catalog.pg_stat_user_tables WHERE seq_scan > 0',
  mssql: `SELECT OBJECT_SCHEMA_NAME(u.object_id), OBJECT_NAME(u.object_id), u.user_scans, u.user_scans * (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = u.object_id AND p.index_id = u.index_id)
    FROM sys.dm_db_index_usage_stats u WHERE u.database_id = DB_ID() AND u.index_id IN (0, 1) AND u.user_scans > 0 AND OBJECTPROPERTY(u.object_id, 'IsUserTable') = 1`,
}
/** Table and hours since its structure was changed, for the last two days. */
const ALTERED: Partial<Record<Engine, string>> = {
  mysql: `SELECT TABLE_NAME, TIMESTAMPDIFF(MINUTE, CREATE_TIME, NOW()) / 60 FROM information_schema.TABLES WHERE TABLE_TYPE = 'BASE TABLE' AND CREATE_TIME > NOW() - INTERVAL 2 DAY AND TABLE_SCHEMA NOT IN ${MYSQL_OWN} LIMIT 2000`,
  mssql: 'SELECT TOP 2000 name, DATEDIFF(minute, modify_date, GETDATE()) / 60.0 FROM sys.tables WHERE modify_date > DATEADD(day, -2, GETDATE()) ORDER BY modify_date DESC',
  oracle: "SELECT o.OBJECT_NAME, (SYSDATE - o.LAST_DDL_TIME) * 24 FROM ALL_OBJECTS o JOIN ALL_USERS u ON u.USERNAME = o.OWNER AND (u.ORACLE_MAINTAINED = 'N' OR u.USERNAME = USER) WHERE o.OBJECT_TYPE = 'TABLE' AND o.LAST_DDL_TIME > SYSDATE - 2 FETCH FIRST 2000 ROWS ONLY",
}
/** Schema, table, rows, and rows changed since the server last counted them. */
const STALE: Partial<Record<Engine, string>> = {
  postgres: 'SELECT schemaname, relname, n_live_tup, n_mod_since_analyze FROM pg_catalog.pg_stat_user_tables WHERE n_mod_since_analyze > greatest(10000, n_live_tup * 0.2) ORDER BY n_mod_since_analyze DESC LIMIT 200',
  mssql: `SELECT TOP 200 OBJECT_SCHEMA_NAME(s.object_id), OBJECT_NAME(s.object_id), MAX(p.rows), MAX(p.modification_counter) FROM sys.stats s JOIN sys.tables t ON t.object_id = s.object_id CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) p
    GROUP BY s.object_id HAVING MAX(p.modification_counter) > 10000 AND MAX(p.modification_counter) > MAX(p.rows) * 0.2 ORDER BY 4 DESC`,
  oracle: `SELECT m.TABLE_OWNER, m.TABLE_NAME, NVL(t.NUM_ROWS, 0), m.INSERTS + m.UPDATES + m.DELETES FROM ALL_TAB_MODIFICATIONS m JOIN ALL_TABLES t ON t.OWNER = m.TABLE_OWNER AND t.TABLE_NAME = m.TABLE_NAME JOIN ALL_USERS u ON u.USERNAME = m.TABLE_OWNER AND (u.ORACLE_MAINTAINED = 'N' OR u.USERNAME = USER)
    WHERE m.PARTITION_NAME IS NULL AND m.INSERTS + m.UPDATES + m.DELETES > GREATEST(10000, NVL(t.NUM_ROWS, 0) * 0.2) ORDER BY 4 DESC FETCH FIRST 200 ROWS ONLY`,
}
const CONNECTIONS: Partial<Record<Engine, string>> = {
  mysql: "SELECT (SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE COMMAND <> 'Daemon'), @@max_connections",
  postgres: "SELECT (SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend'), pg_catalog.current_setting('max_connections')::int - pg_catalog.current_setting('superuser_reserved_connections')::int",
  oracle: "SELECT (SELECT COUNT(*) FROM V$PROCESS), (SELECT TO_NUMBER(VALUE) FROM V$PARAMETER WHERE NAME = 'processes') FROM DUAL",
}
const WANTED = `SELECT TOP 50 OBJECT_NAME(d.object_id, d.database_id), CONCAT_WS(', ', d.equality_columns, d.inequality_columns), s.avg_user_impact FROM sys.dm_db_missing_index_details d
  JOIN sys.dm_db_missing_index_groups g ON g.index_handle = d.index_handle JOIN sys.dm_db_missing_index_group_stats s ON s.group_handle = g.index_group_handle
  WHERE d.database_id = DB_ID() AND s.last_user_seek > DATEADD(minute, -10, GETDATE()) AND s.avg_user_impact >= 30 ORDER BY s.avg_user_impact * s.user_seeks DESC`
const CLICKHOUSE = `SELECT any(query), any(current_database), any(user), count(), sum(query_duration_ms), max(query_duration_ms), sum(read_rows), sum(result_rows)
  FROM system.query_log WHERE type = 'QueryFinish' AND is_initial_query AND event_time > now() - INTERVAL 1 MINUTE AND query NOT ILIKE '%system.%' GROUP BY normalized_query_hash ORDER BY 5 DESC LIMIT 100`

/** The queries that ran between two lists, by what was added to their sums. */
export function added(before: SlowQuery[], after: SlowQuery[], deep = DEEP): SlowQuery[] {
  const grouped = (all: SlowQuery[]): Map<string, SlowQuery> => {
    const out = new Map<string, SlowQuery>()
    for (const q of all) {
      const key = JSON.stringify([patternOf(q.sql), q.database, q.user])
      const old = out.get(key)
      out.set(key, old ? { ...old, calls: old.calls + q.calls, ms: old.ms + q.ms, read: old.read + q.read, given: old.given + q.given } : q)
    }
    return out
  }
  const first = grouped(before)
  // One that is new in a full list may have been just below its end before, with at most that much time.
  const least = before.length >= deep ? Math.min(...before.map((q) => q.ms)) : 0
  return [...grouped(after)].flatMap(([key, q]) => {
    const old = first.get(key)
    if (!old) return q.ms > least ? [{ ...q, ms: q.ms - least, ...(least ? { calls: Math.max(1, Math.round((q.calls * (q.ms - least)) / q.ms)), read: (q.read * (q.ms - least)) / q.ms, given: (q.given * (q.ms - least)) / q.ms } : {}) }] : []
    const calls = q.calls - old.calls
    if (calls <= 0 || q.ms <= old.ms) return []
    const ms = q.ms - old.ms
    // The longest run is only known since the server began to count.
    return [{ ...q, calls, ms, longest: null, read: Math.max(0, q.read - old.read), given: Math.max(0, q.given - old.given) }]
  }).sort((a, b) => b.ms - a.ms)
}

/** Looks at a server twice and says what could make it slow. It only reads what the server tells about itself. */
export async function whySlow(session: DbSession, engine: Engine, spanMs = SPAN_MS): Promise<SlowReport> {
  const unseen: string[] = []
  const rows = async (sql: string): Promise<Row[]> => ((await session.execute(sql, { maxRows: 20_000 }))[0]?.rows ?? []).map((r) => r.map((c: Cell) => (isClipped(c) ? c.preview : c)))
  /** For what needs a right that not every account has. */
  const look = async (sql: string | undefined, missing?: string): Promise<Row[]> => {
    if (!sql) return []
    try { return await rows(sql) } catch (error) {
      if (!session.alive) throw error
      if (missing) unseen.push(missing)
      return []
    }
  }
  const scansOf = async (missing?: string): Promise<Scan[]> => (await look(SCANS[engine], missing)).map((r) => ({ schema: r[0] ?? '', table: r[1] ?? '', times: r[2] === null ? null : Number(r[2]), rows: Number(r[3]) || 0 }))
  const counts = async (first: boolean): Promise<SlowQuery[] | null> => {
    if (!['mysql', 'postgres', 'mssql', 'oracle'].includes(engine)) return null
    try {
      const found = await slowestQueries(session, engine, DEEP)
      if (!found.missing) return found.queries
      if (first) unseen.push('Which queries take the most time, because this server does not count them. “Slowest queries” says how to turn that on.')
    } catch (error) {
      if (!session.alive) throw error
      if (first) unseen.push('Which queries take the most time, because this account may not see it.')
    }
    return null
  }

  let roundTrip = Infinity
  if (session.processes === undefined || engine === 'oracle' || engine === 'clickhouse') {
    for (let i = 0; i < 3; i++) {
      const from = performance.now()
      await rows(engine === 'db2' ? 'VALUES 1' : engine === 'hana' ? 'SELECT 1 FROM DUMMY' : engine === 'oracle' ? 'SELECT 1 FROM DUAL' : 'SELECT 1')
      roundTrip = Math.min(roundTrip, performance.now() - from)
    }
  } else roundTrip = 0
  const started = performance.now()
  const before = await counts(true)
  const scansBefore = await scansOf('Which tables are read from start to end, because this account may not see it.')
  const could = !unseen.some((u) => u.startsWith('Which tables are read'))
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, spanMs - (performance.now() - started))))
  const processes = (await listProcesses(session, engine)).map((p) => (p.blockedBy.length && p.seconds < 2 ? { ...p, blockedBy: [] } : p))
  const after = before && (await counts(false))
  const scansAfter = could ? await scansOf() : []
  let span = (performance.now() - started) / 1000
  let hot = before && after && added(before, after)
  if (engine === 'clickhouse') {
    // It writes down what ran every few seconds, so the last minute says more than two looks.
    span = 60
    hot = (await look(CLICKHOUSE, 'Which queries take the most time, because this account may not read system.query_log.')).map((r) => ({ sql: r[0] ?? '', database: r[1] ?? '', user: r[2] ?? '', calls: Number(r[3]), ms: Number(r[4]), longest: Number(r[5]), read: Number(r[6]), readsPages: false, given: Number(r[7]) }))
  }
  if (engine === 'mysql') await look('SELECT 1 FROM information_schema.INNODB_TRX LIMIT 1', 'What other users run and lock, because this account does not have the PROCESS right.')
  if (engine === 'postgres' && processes.some((p) => p.sql === '<insufficient privilege>')) unseen.push('What other users run, because this account is not a member of pg_read_all_stats.')
  if (engine === 'postgres') unseen.push('When a table was last changed, because PostgreSQL does not keep that.')
  const old = new Map(scansBefore.map((s) => [JSON.stringify([s.schema, s.table]), s]))
  const [used, most] = (await look(CONNECTIONS[engine]))[0] ?? []
  const facts: SlowFacts = {
    engine, span, roundTrip, processes, hot, unseen,
    scans: scansAfter.flatMap((s) => {
      const was = old.get(JSON.stringify([s.schema, s.table]))
      const more = s.rows - (was?.rows ?? 0)
      return more > 0 ? [{ ...s, times: s.times === null ? null : s.times - (was?.times ?? 0), rows: more }] : []
    }),
    ...(used && most ? { connections: { used: Number(used), most: Number(most) } } : {}),
    altered: (await look(ALTERED[engine])).map((r) => ({ table: r[0] ?? '', hours: Number(r[1]) || 0 })),
    stale: (await look(STALE[engine])).map((r) => {
      const [schema, table] = [r[0] ?? '', r[1] ?? '']
      const at = `${quoteIdent(schema, engine)}.${quoteIdent(table, engine)}`
      return { schema, table, rows: Number(r[2]) || 0, changed: Number(r[3]) || 0, sql: engine === 'postgres' ? `ANALYZE ${at};` : engine === 'mssql' ? `UPDATE STATISTICS ${at};` : `BEGIN DBMS_STATS.GATHER_TABLE_STATS(${literal(schema, 'text', engine)}, ${literal(table, 'text', engine)}); END;` }
    }),
    wanted: engine === 'mssql' ? (await look(WANTED)).map((r) => ({ table: r[0] ?? '', columns: (r[1] ?? '').split(', ').map((c) => c.replace(/^\[|\]$/g, '')), gain: Number(r[2]) || 0 })) : [],
  }
  return causesOf(facts)
}
