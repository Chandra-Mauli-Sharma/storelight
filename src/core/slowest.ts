import type { Cell, Engine, SlowQueries, SlowQuery } from '../shared/types'
import { isClipped } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'

const MOST = 100
const text = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : (isClipped(cell) ? cell.preview : cell).slice(0, 20_000))
const number = (cell: Cell | undefined): number => Number(text(cell)) || 0
/** What Storelight and other tools ask to draw their lists, and settings that every program sends. */
const OWN = /\b(?:information_schema|performance_schema|pg_catalog|pg_stat_\w+|pg_toast)\b|\b(?:sys|system)\.\w+|\bv\$\w+|\ball_(?:objects|tables|tab_columns|constraints)\b|^\s*(?:set|show|use|reset|discard|begin|start\s+transaction|explain|alter\s+session)\b/i

/** Columns: statement, database, user, times run, milliseconds in all, longest, read, given, and the time since when it is counted. */
const MYSQL = (sample: boolean): string => `SELECT ${sample ? 'COALESCE(QUERY_SAMPLE_TEXT, DIGEST_TEXT)' : 'DIGEST_TEXT'}, COALESCE(SCHEMA_NAME, ''), '', COUNT_STAR, SUM_TIMER_WAIT / 1e9, MAX_TIMER_WAIT / 1e9, SUM_ROWS_EXAMINED, SUM_ROWS_SENT + SUM_ROWS_AFFECTED, FIRST_SEEN, SUM_NO_INDEX_USED
  FROM performance_schema.events_statements_summary_by_digest WHERE DIGEST_TEXT IS NOT NULL ORDER BY SUM_TIMER_WAIT DESC LIMIT 400`
const MSSQL = `SELECT TOP 400 MAX(SUBSTRING(t.text, s.statement_start_offset / 2 + 1, (CASE s.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE s.statement_end_offset END - s.statement_start_offset) / 2 + 1)),
    COALESCE(DB_NAME(MAX(CONVERT(int, a.value))), ''), '', SUM(s.execution_count), SUM(s.total_elapsed_time) / 1000.0, MAX(s.max_elapsed_time) / 1000.0, SUM(s.total_logical_reads), SUM(s.total_rows), CONVERT(varchar(19), MIN(s.creation_time), 120)
  FROM sys.dm_exec_query_stats s CROSS APPLY sys.dm_exec_sql_text(s.sql_handle) t OUTER APPLY (SELECT value FROM sys.dm_exec_plan_attributes(s.plan_handle) WHERE attribute = 'dbid') a
  WHERE t.text IS NOT NULL GROUP BY s.query_hash ORDER BY 5 DESC`
const ORACLE = `SELECT SQL_FULLTEXT, '', PARSING_SCHEMA_NAME, EXECUTIONS, ELAPSED_TIME / 1000, NULL, BUFFER_GETS, ROWS_PROCESSED, FIRST_LOAD_TIME FROM V$SQLAREA
  WHERE EXECUTIONS > 0 AND PARSING_SCHEMA_NAME NOT IN (SELECT USERNAME FROM ALL_USERS WHERE ORACLE_MAINTAINED = 'Y' AND USERNAME <> 'SYSTEM') ORDER BY ELAPSED_TIME DESC FETCH FIRST 400 ROWS ONLY`
const CLICKHOUSE = `SELECT any(query), any(current_database), arrayStringConcat(groupUniqArray(3)(user), ', '), count(), sum(query_duration_ms), max(query_duration_ms), sum(read_rows), sum(result_rows), toString(min(event_time))
  FROM system.query_log WHERE type = 'QueryFinish' AND is_initial_query AND event_time > now() - INTERVAL 7 DAY GROUP BY normalized_query_hash ORDER BY 5 DESC LIMIT 400`

/** The statements that a server spent the most time on, as it counted them itself. */
export async function slowestQueries(session: DbSession, engine: Engine, most = MOST): Promise<SlowQueries> {
  const ask = async (sql: string): Promise<Cell[][]> => (await session.execute(sql, { maxRows: 400 }))[0]?.rows ?? []
  const missing = (message: string, sql?: string): SlowQueries => ({ queries: [], missing: { message, ...(sql ? { sql } : {}) } })
  let rows: Cell[][]
  if (engine === 'mysql') {
    if (!/^(?:1|on)$/i.test(text((await ask('SELECT @@performance_schema'))[0]?.[0]))) {
      return missing('This server does not count its queries. Add performance_schema = ON under [mysqld] in its settings and restart it. MariaDB leaves this off unless it is asked for.')
    }
    // MySQL 8 keeps an example with real values. MariaDB and older ones only have the pattern.
    rows = await ask(MYSQL(true)).catch((error: unknown) => { if (session.alive && /QUERY_SAMPLE_TEXT/.test(String(error))) return ask(MYSQL(false)); throw error })
  } else if (engine === 'postgres') {
    const [at] = await ask("SELECT pg_catalog.quote_ident(n.nspname), pg_catalog.current_setting('shared_preload_libraries') LIKE '%pg_stat_statements%' FROM (SELECT 1) one LEFT JOIN pg_catalog.pg_extension e ON e.extname = 'pg_stat_statements' LEFT JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace")
    if (!/^t/.test(text(at?.[1])) && !text(at?.[0])) return missing("This server does not count its queries. Put pg_stat_statements in shared_preload_libraries in postgresql.conf and restart it. Cloud services have a setting for it, and many have it on already.")
    if (!text(at?.[0])) return missing('This server can count its queries, but the extension that shows them is not in this database.', 'CREATE EXTENSION pg_stat_statements;')
    const view = `${text(at![0])}.pg_stat_statements`
    const query = (time: string, max: string): string => `SELECT s.query, d.datname, pg_catalog.pg_get_userbyid(s.userid), s.calls, s.${time}, s.${max}, s.shared_blks_hit + s.shared_blks_read, s.rows, NULL
      FROM ${view} s JOIN pg_catalog.pg_database d ON d.oid = s.dbid ORDER BY s.${time} DESC LIMIT 400`
    rows = await ask(query('total_exec_time', 'max_exec_time')).catch((error: unknown) => {
      // The columns had other names before PostgreSQL 13.
      if (session.alive && /total_exec_time/.test(String(error))) return ask(query('total_time', 'max_time'))
      if (/shared_preload_libraries/.test(String(error))) return []
      throw error
    })
    if (!rows.length) return missing('This server does not count its queries yet. Put pg_stat_statements in shared_preload_libraries in postgresql.conf and restart it.')
  } else if (engine === 'mssql') rows = await ask(MSSQL)
  else if (engine === 'oracle') rows = await ask(ORACLE)
  else if (engine === 'clickhouse') rows = await ask(CLICKHOUSE)
  else throw new DbError('This kind of server does not count its queries in a way that Storelight can read.')

  const pages = engine !== 'mysql' && engine !== 'clickhouse'
  const all = rows.filter((r) => text(r[0]).trim() && !OWN.test(text(r[0])) && !['mysql', 'sys', 'performance_schema', 'information_schema'].includes(text(r[1])))
  const queries = all.slice(0, most).map((r): SlowQuery => {
    const [calls, ms, read, given] = [Math.max(1, number(r[3])), number(r[4]), number(r[6]), number(r[7])]
    return { sql: text(r[0]).trim(), database: text(r[1]), user: text(r[2]), calls, ms, longest: r[5] === null ? null : number(r[5]), read, readsPages: pages, given, ...(number(r[9]) > 0 ? { noIndex: true as const } : {}) }
  })
  const since = all.map((r) => text(r[8])).filter(Boolean).sort()[0]
  return { queries, total: all.reduce((sum, r) => sum + number(r[4]), 0), ...(since ? { since } : {}) }
}
