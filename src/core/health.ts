import type { Look } from '../shared/health'
import { isClipped, type Cell, type Engine } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'

const number = (cell: Cell | undefined): number | null => {
  const n = cell === null || cell === undefined || isClipped(cell) || !cell.trim() ? NaN : Number(cell)
  return Number.isFinite(n) ? n : null
}

/** Columns: connections, running, waiting, queries, reads from memory, reads from the disk, and the most connections. The look itself is left out. */
const NOW: Partial<Record<Engine, string>> = {
  postgres: `SELECT (SELECT count(*) - 1 FROM pg_catalog.pg_stat_activity WHERE datname IS NOT NULL), (SELECT count(*) - 1 FROM pg_catalog.pg_stat_activity WHERE state = 'active' AND datname IS NOT NULL),
    (SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE wait_event_type = 'Lock'), sum(xact_commit + xact_rollback), sum(blks_hit), sum(blks_read), pg_catalog.current_setting('max_connections') FROM pg_catalog.pg_stat_database`,
  mssql: `SELECT (SELECT COUNT(*) - 1 FROM sys.dm_exec_sessions WHERE is_user_process = 1), (SELECT COUNT(*) - 1 FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id WHERE s.is_user_process = 1),
    (SELECT COUNT(*) FROM sys.dm_exec_requests WHERE blocking_session_id > 0), (SELECT MAX(cntr_value) FROM sys.dm_os_performance_counters WHERE counter_name = 'Batch Requests/sec'),
    (SELECT MAX(cntr_value) FROM sys.dm_os_performance_counters WHERE counter_name = 'Page lookups/sec' AND object_name LIKE '%Buffer Manager%') - (SELECT MAX(cntr_value) FROM sys.dm_os_performance_counters WHERE counter_name = 'Page reads/sec' AND object_name LIKE '%Buffer Manager%'),
    (SELECT MAX(cntr_value) FROM sys.dm_os_performance_counters WHERE counter_name = 'Page reads/sec' AND object_name LIKE '%Buffer Manager%'), @@MAX_CONNECTIONS`,
  oracle: `SELECT (SELECT COUNT(*) - 1 FROM v$session WHERE type = 'USER'), (SELECT COUNT(*) - 1 FROM v$session WHERE type = 'USER' AND status = 'ACTIVE'), (SELECT COUNT(*) FROM v$session WHERE blocking_session IS NOT NULL),
    (SELECT value FROM v$sysstat WHERE name = 'user calls'), (SELECT value FROM v$sysstat WHERE name = 'session logical reads') - (SELECT value FROM v$sysstat WHERE name = 'physical reads'),
    (SELECT value FROM v$sysstat WHERE name = 'physical reads'), (SELECT MAX(TO_NUMBER(value)) FROM v$parameter WHERE name = 'sessions') FROM dual`,
}
const SIZE: Partial<Record<Engine, string>> = {
  postgres: 'SELECT sum(pg_catalog.pg_database_size(oid)) FROM pg_catalog.pg_database WHERE pg_catalog.has_database_privilege(oid, \'CONNECT\')',
  mysql: 'SELECT SUM(DATA_LENGTH + INDEX_LENGTH) FROM information_schema.TABLES',
  mssql: 'SELECT SUM(CONVERT(bigint, size)) * 8192 FROM sys.master_files',
  oracle: 'SELECT SUM(bytes) FROM user_segments',
}
const STATUS = ['Threads_connected', 'Threads_running', 'Innodb_row_lock_current_waits', 'Questions', 'Innodb_buffer_pool_read_requests', 'Innodb_buffer_pool_reads'] as const

/** One quick look at a server, on a connection of its own. */
export async function lookAt(session: DbSession, engine: Engine, withSize: boolean): Promise<Look & { most: number | null }> {
  const ask = async (sql: string): Promise<Cell[][]> => (await session.execute(sql, { maxRows: 100 }))[0]?.rows ?? []
  const started = performance.now()
  await ask(engine === 'db2' ? 'VALUES 1' : engine === 'hana' ? 'SELECT 1 FROM DUMMY' : engine === 'oracle' ? 'SELECT 1 FROM dual' : 'SELECT 1')
  const ping = performance.now() - started
  let row: (number | null)[]
  if (engine === 'mysql') {
    const status = new Map((await ask(`SHOW GLOBAL STATUS WHERE Variable_name IN (${STATUS.map((s) => `'${s}'`).join(', ')})`)).map((r) => [String(r[0]).toLowerCase(), number(r[1])]))
    const [connected, running, ...rest] = STATUS.map((s) => status.get(s.toLowerCase()) ?? null)
    const [waiting, questions, requests, reads] = rest as (number | null)[]
    // Requests count the reads from the disk too.
    row = [connected! - 1, running! - 1, waiting!, questions!, requests === null || reads === null ? null : requests! - reads!, reads!, number((await ask('SELECT @@max_connections'))[0]?.[0])]
  } else {
    const rows = await ask(NOW[engine]!).catch((error: unknown) => {
      if (engine === 'oracle' && /ORA-(?:00942|01031)|V_\$\w+.*does not exist|insufficient privileges/i.test(String((error as Error).message))) throw new DbError('This account may not look at the server. Give it the role SELECT_CATALOG_ROLE, or use another account.')
      if (engine === 'mssql' && /VIEW SERVER (?:PERFORMANCE )?STATE/i.test(String((error as Error).message))) throw new DbError('This account may not look at the server. Give it the right VIEW SERVER STATE, or use another account.')
      throw error
    })
    row = rows[0]?.map(number) ?? []
  }
  const [connections = null, running = null, waiting = null, queries = null, hits = null, reads = null, most = null] = row
  // Counting may need a right that this account lacks, and the rest is worth having without it.
  const size = withSize ? number((await ask(SIZE[engine]!).catch(() => []))[0]?.[0]) : null
  const none = (n: number | null): number | null => (n === null ? null : Math.max(0, n))
  return { at: Date.now(), ping, connections: none(connections), running: none(running), waiting, size, queries, hits, reads, most }
}
