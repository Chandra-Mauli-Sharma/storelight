import type { Change, Publication, Replication } from '../shared/replication'
import { CHANGES, withoutPassword } from '../shared/replication'
import type { DbSession } from './driver'
import { DbError } from './errors'

type Rows = (string | null)[][]
/** Reads the publications, subscriptions and slots of a PostgreSQL database. */
export async function readReplication(session: DbSession): Promise<Replication> {
  const read = async (sql: string): Promise<Rows> => ((await session.execute(sql, { maxRows: 100_000 }))[0]?.rows ?? []) as Rows
  const maybe = (sql: string): Promise<Rows | null> => read(sql).catch(() => {
    if (!session.alive) throw new DbError('The connection to the server was lost.', { code: 'CONNECTION_LOST' })
    return null
  })
  const [about] = await read("SELECT current_setting('server_version_num'), current_setting('wal_level')")
  const version = Math.floor(Number(about![0]) / 10_000)
  if (version < 10) throw new DbError('Publications came with PostgreSQL 10, and this server is older.', { code: 'NOT_SUPPORTED' })
  const lists = version >= 15
  const publications = await read(`SELECT pubname, puballtables::text, pubinsert::text, pubupdate::text, pubdelete::text, ${version >= 11 ? 'pubtruncate::text' : "'false'"}, oid::text FROM pg_catalog.pg_publication ORDER BY pubname`)
  const members = await read(
    `SELECT r.prpubid::text, n.nspname, c.relname, ${lists ? "(SELECT json_agg(a.attname ORDER BY a.attnum) FROM pg_catalog.pg_attribute a WHERE a.attrelid = r.prrelid AND a.attnum = ANY (r.prattrs))::text, pg_catalog.pg_get_expr(r.prqual, r.prrelid)" : 'NULL, NULL'}
     FROM pg_catalog.pg_publication_rel r JOIN pg_catalog.pg_class c ON c.oid = r.prrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace ORDER BY n.nspname, c.relname`,
  )
  const schemas = lists ? await read('SELECT p.pnpubid::text, n.nspname FROM pg_catalog.pg_publication_namespace p JOIN pg_catalog.pg_namespace n ON n.oid = p.pnnspid ORDER BY 2') : []
  const here = '(SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())'
  const subscriptions = (await maybe(
    `SELECT s.subname, s.subenabled::text, array_to_json(s.subpublications)::text, s.subslotname, (count(w.pid) > 0)::text, (extract(epoch FROM max(w.latest_end_time)) * 1000)::bigint::text,
       (SELECT count(*) FROM pg_catalog.pg_subscription_rel r WHERE r.srsubid = s.oid AND r.srsubstate <> 'r')::text, (SELECT count(*) FROM pg_catalog.pg_subscription_rel r WHERE r.srsubid = s.oid AND r.srsubstate = 'r')::text
     FROM pg_catalog.pg_subscription s LEFT JOIN pg_catalog.pg_stat_subscription w ON w.subid = s.oid WHERE s.subdbid = ${here} GROUP BY s.oid, s.subname, s.subenabled, s.subpublications, s.subslotname ORDER BY s.subname`,
  )) ?? []
  // Only a superuser may see where the rows come from.
  const from = new Map((await maybe(`SELECT subname, subconninfo FROM pg_catalog.pg_subscription WHERE subdbid = ${here}`))?.map((r) => [r[0], withoutPassword(r[1] ?? '')]))
  const errors = lists ? new Map((await maybe('SELECT subname, (apply_error_count + sync_error_count)::text FROM pg_catalog.pg_stat_subscription_stats'))?.map((r) => [r[0], Number(r[1])])) : null
  const slots = (await maybe(
    `SELECT slot_name, (slot_type = 'logical')::text, coalesce(database, ''), active::text, CASE WHEN pg_catalog.pg_is_in_recovery() THEN NULL ELSE pg_catalog.pg_wal_lsn_diff(pg_catalog.pg_current_wal_lsn(), restart_lsn) END::bigint::text, ${version >= 13 ? "(wal_status = 'lost')::text" : "'false'"}
     FROM pg_catalog.pg_replication_slots WHERE NOT ${version >= 10 ? 'temporary' : 'false'} ORDER BY slot_name`,
  )) ?? []
  const tables = await read(
    `SELECT n.nspname, c.relname, (c.relreplident IN ('f', 'i') OR (c.relreplident = 'd' AND EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisprimary)))::text
     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN (${version >= 13 ? "'r', 'p'" : "'r'"}) AND c.relpersistence = 'p' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' ORDER BY n.nspname <> 'public', n.nspname, c.relname`,
  )
  return {
    version, walLevel: about![1]!,
    publications: publications.map(([name, all, ...rest]): Publication => {
      const id = rest[4]
      return {
        name: name!, all: all === 'true', changes: CHANGES.filter((_, i) => rest[i] === 'true') as Change[], schemas: schemas.filter((s) => s[0] === id).map((s) => s[1]!),
        tables: members.filter((m) => m[0] === id).map(([, schema, table, columns, filter]) => ({ schema: schema!, name: table!, columns: columns ? (JSON.parse(columns) as string[]) : null, filter: (filter ?? '').replace(/^\(([^()]*)\)$/, '$1') })),
      }
    }),
    subscriptions: subscriptions.map(([name, enabled, list, slot, running, heard, copying, ready]) => ({
      name: name!, enabled: enabled === 'true', publications: JSON.parse(list ?? '[]') as string[], slot: slot ?? '', from: from.get(name) ?? '', running: running === 'true', heard: heard === null || heard === undefined ? null : Number(heard),
      copying: Number(copying), ready: Number(ready), errors: errors?.get(name!) ?? null,
    })),
    slots: slots.map(([name, logical, database, active, kept, lost]) => ({ name: name!, logical: logical === 'true', database: database!, active: active === 'true', kept: kept === null || kept === undefined ? null : Number(kept), lost: lost === 'true' })),
    tables: tables.map(([schema, name, keyed]) => ({ schema: schema!, name: name!, keyed: keyed === 'true' })),
  }
}
