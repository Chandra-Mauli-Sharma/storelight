import type { Cell, Engine, ServerProcess } from '../shared/types'
import { isClipped, isFile } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'

const MAX_SQL = 20_000
const text = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : (isClipped(cell) ? cell.preview : cell).slice(0, MAX_SQL))

async function rows(session: DbSession, sql: string): Promise<string[][]> {
  const [set] = await session.execute(sql, { maxRows: 20_000 })
  return (set?.rows ?? []).map((r) => r.map(text))
}

/** The connections of other programs and tabs to the server, without the server's own background work. */
export function listProcesses(session: DbSession, engine: Engine): Promise<ServerProcess[]> {
  if (session.processes) return session.processes()
  if (isFile(engine)) throw new DbError('A database file has no server.')
  return engine === 'postgres' ? postgres(session) : engine === 'mssql' ? mssql(session) : mysql(session)
}

async function mssql(session: DbSession): Promise<ServerProcess[]> {
  const found = await rows(
    session,
    `SELECT s.session_id, s.login_name, COALESCE(s.host_name, ''), DB_NAME(s.database_id), COALESCE(s.program_name, ''), CASE WHEN r.session_id IS NOT NULL THEN 'running' WHEN s.open_transaction_count > 0 THEN 'transaction' ELSE 'idle' END,
       CASE WHEN r.blocking_session_id > 0 THEN 'Waiting for a lock' ELSE '' END, DATEDIFF(second, CASE WHEN r.start_time > '20000101' THEN r.start_time WHEN r.session_id IS NULL AND s.last_request_end_time > s.login_time THEN s.last_request_end_time ELSE s.login_time END, GETDATE()), COALESCE(t.text, ''), r.blocking_session_id
     FROM sys.dm_exec_sessions s LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL
       OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.most_recent_sql_handle)) t
     WHERE s.is_user_process = 1 AND s.session_id <> @@SPID`,
  )
  return found.map(([id, user, from, database, app, state, detail, seconds, sql, blocker]) => ({
    id: id!, user: user!, from: from!, database: database!, app: app!, state: state as ServerProcess['state'], detail: detail!, seconds: Math.max(0, Number(seconds)), sql: sql!, blockedBy: Number(blocker) > 0 ? [blocker!] : [],
  }))
}

async function postgres(session: DbSession): Promise<ServerProcess[]> {
  const found = await rows(
    session,
    `SELECT pid::text, usename, coalesce(client_addr::text, 'local'), datname, application_name, state, wait_event_type,
       greatest(0, floor(extract(epoch FROM clock_timestamp() - CASE WHEN state = 'active' THEN query_start ELSE state_change END)))::bigint::text,
       query, array_to_string(pg_catalog.pg_blocking_pids(pid), ',')
     FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_catalog.pg_backend_pid()`,
  )
  return found.map(([id, user, from, database, app, state, wait, seconds, sql, blockers]) => ({
    id: id!, user: user!, from: from!, database: database!, app: app!,
    state: state === 'active' || state === 'fastpath function call' ? 'running' : state!.startsWith('idle in transaction') ? 'transaction' : 'idle',
    detail: state === 'active' && wait === 'Lock' ? 'Waiting for a lock' : '',
    seconds: Number(seconds), sql: sql!, blockedBy: blockers ? [...new Set(blockers.split(','))] : [],
  }))
}

async function mysql(session: DbSession): Promise<ServerProcess[]> {
  const [self] = await rows(session, 'SELECT CONNECTION_ID()')
  // These need rights or tables that some servers do not have. The list is still useful without them.
  const optional = (sql: string): Promise<string[][]> => rows(session, sql).catch(() => {
    if (!session.alive) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    return []
  })
  const list = await rows(session, 'SHOW FULL PROCESSLIST')
  const open = new Set((await optional('SELECT trx_mysql_thread_id FROM information_schema.INNODB_TRX')).map((r) => r[0]))
  const waits = [
    ...(await optional(
      `SELECT r.PROCESSLIST_ID, b.PROCESSLIST_ID FROM performance_schema.data_lock_waits w
       JOIN performance_schema.threads r ON r.THREAD_ID = w.REQUESTING_THREAD_ID JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID`,
    )),
    ...(await optional(
      `SELECT r.trx_mysql_thread_id, b.trx_mysql_thread_id FROM information_schema.INNODB_LOCK_WAITS w
       JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id`,
    )),
    ...(await optional(
      `SELECT r.PROCESSLIST_ID, b.PROCESSLIST_ID FROM performance_schema.metadata_locks w
       JOIN performance_schema.metadata_locks g ON g.OBJECT_TYPE = w.OBJECT_TYPE AND g.OBJECT_SCHEMA = w.OBJECT_SCHEMA AND g.OBJECT_NAME = w.OBJECT_NAME AND g.LOCK_STATUS = 'GRANTED' AND g.OWNER_THREAD_ID <> w.OWNER_THREAD_ID
       JOIN performance_schema.threads r ON r.THREAD_ID = w.OWNER_THREAD_ID JOIN performance_schema.threads b ON b.THREAD_ID = g.OWNER_THREAD_ID
       WHERE w.LOCK_STATUS = 'PENDING' AND w.OBJECT_TYPE = 'TABLE'`,
    )),
  ]
  const blockers = new Map<string, Set<string>>()
  for (const [waiting, blocking] of waits) if (waiting && blocking && waiting !== blocking) blockers.set(waiting, (blockers.get(waiting) ?? new Set()).add(blocking))
  return list
    .filter(([id, user, , , command]) => id !== self![0] && user !== 'system user' && user !== 'event_scheduler' && !/^(?:Daemon|Binlog Dump)/.test(command!))
    .map(([id, user, host, database, command, seconds, detail, sql]) => ({
      id: id!, user: user!, from: host!.replace(/:\d+$/, ''), database: database!, app: '',
      state: command !== 'Sleep' ? 'running' : open.has(id!) ? 'transaction' : 'idle',
      detail: detail!, seconds: Math.max(0, Number(seconds) || 0), sql: sql!, blockedBy: [...(blockers.get(id!) ?? [])],
    }))
}

/** Stops the query that a connection runs, or ends the connection. Checks first that it is still the one the person saw. */
export async function stopProcess(session: DbSession, engine: Engine, seen: ServerProcess, what: 'query' | 'connection'): Promise<void> {
  const look = async (): Promise<ServerProcess | undefined> => (await listProcesses(session, engine)).find((p) => p.id === seen.id && p.user === seen.user && p.from === seen.from)
  let now = await look()
  // MongoDB leaves work out of its list for a moment now and then, while it starts the next part of it.
  for (let again = 0; again < 3 && engine === 'mongodb' && (!now || (what === 'query' && now.sql !== seen.sql)); again++) { await new Promise((r) => setTimeout(r, 100)); now = await look() }
  if (!now) throw new DbError('That connection has already ended.')
  if (what === 'query' && (now.state !== 'running' || now.sql !== seen.sql)) throw new DbError('That query has already finished.')
  if (session.stopProcess) return session.stopProcess(now, what)
  const id = BigInt(now.id)
  if (engine === 'mssql') {
    if (what === 'query') throw new DbError('SQL Server can only end a whole connection.')
    await session.execute(`KILL ${id}`, { maxRows: 0 })
  } else if (engine === 'postgres') {
    const [done] = await rows(session, `SELECT pg_catalog.${what === 'query' ? 'pg_cancel_backend' : 'pg_terminate_backend'}(${id})`)
    if (!/^t/.test(done![0]!)) throw new DbError('That connection has already ended.')
  } else await session.execute(`KILL ${what === 'query' ? 'QUERY' : 'CONNECTION'} ${id}`, { maxRows: 0 })
}
