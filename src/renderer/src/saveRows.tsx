import { brokenCheck } from '../../shared/checks'
import { changeSql } from '../../shared/rows'
import { isSql, type ProfileSummary, type RowChange, type StatementUndo, type TableDetail } from '../../shared/types'
import { ask } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { attempt, getState, setState, toast, useApp } from './state'

/** How many saves of one table can be put back. They are kept only while the app is open, because they hold rows. */
const MAX_SAVES = 20
const placeOf = (connection: string, database: string, detail: TableDetail): string => JSON.stringify([connection, database, detail.schema, detail.name])

/** How many saves of this table can be put back. */
export const useSaves = (connection: string, database: string, detail: TableDetail): number =>
  useApp((s) => s.saves[placeOf(connection, database, detail)]?.length ?? 0)

const countOf = (n: number): string => `${n} ${n === 1 ? 'change' : 'changes'}`

/** Shows the SQL of row changes, and runs it when the person agrees. Returns whether they were saved. */
export async function saveRows(profile: ProfileSummary, tab: string, database: string, detail: TableDetail, changes: () => RowChange[], started: (saving: boolean) => void, onUndo: () => void): Promise<boolean> {
  let list: RowChange[]
  try { list = changes() } catch (e) { toast(errorInfo(e).message, 'bad'); return false }
  const saved = await run(profile, tab, database, detail, list, started, false)
  if (!saved) return false
  const place = placeOf(profile.id, database, detail)
  // An older save cannot be put back over one that cannot.
  setState((s) => ({ saves: { ...s.saves, [place]: saved.undo ? [...(s.saves[place] ?? []), saved.undo].slice(-MAX_SAVES) : [] } }))
  toast(`Saved ${countOf(saved.count)}`, 'good', saved.undo ? { label: 'Undo', run: onUndo } : undefined)
  return true
}

/** Remembers what a statement in a query tab changed, beside the saves of its table. */
export function keepUndo(connection: string, database: string, { schema, table, changes }: StatementUndo): void {
  const place = JSON.stringify([connection, database, schema, table])
  setState((s) => ({ saves: { ...s.saves, [place]: [...(s.saves[place] ?? []), changes].slice(-MAX_SAVES) } }))
}
/** Puts back what one statement changed, which need not be the last change of its table. */
export async function undoStatement(profile: ProfileSummary, tab: string, database: string, { schema, table, changes }: StatementUndo, started: (saving: boolean) => void): Promise<boolean> {
  const detail = await attempt(() => api.table(profile.id, database, schema, table))
  return Boolean(detail) && putRowsBack(profile, tab, database, detail!, started, changes)
}
/** Whether it was not put back yet. */
export const useCanUndo = (connection: string, database: string, undo: StatementUndo | undefined): boolean =>
  useApp((s) => undo !== undefined && (s.saves[JSON.stringify([connection, database, undo.schema, undo.table])] ?? []).includes(undo.changes))

/** Puts back the rows as they were before the last save of this table, or before the one that is given. */
export async function putRowsBack(profile: ProfileSummary, tab: string, database: string, detail: TableDetail, started: (saving: boolean) => void, statement?: RowChange[]): Promise<boolean> {
  const place = placeOf(profile.id, database, detail)
  const back = statement ?? getState().saves[place]?.at(-1)
  if (!back) { toast('There is nothing left to put back'); return false }
  const done = await run(profile, tab, database, detail, back, started, true, statement !== undefined)
  if (!done) return false
  setState((s) => ({ saves: { ...s.saves, [place]: (s.saves[place] ?? []).filter((b) => b !== back) } }))
  toast(`Put back ${countOf(done.count)}`, 'good')
  return true
}

async function run(profile: ProfileSummary, tab: string, database: string, detail: TableDetail, list: RowChange[], started: (saving: boolean) => void, back: boolean, statement = false): Promise<{ count: number; undo: RowChange[] | null } | null> {
  let sql: string[]
  try {
    sql = list.map((c) => changeSql(c, detail, profile.engine, true))
  } catch (e) {
    toast(errorInfo(e).message, 'bad')
    return null
  }
  const production = profile.environment === 'production'
  const removes = back && list.every((c) => c.type === 'delete')
  const cascades = back && list.some((c) => c.type === 'insert') && detail.referencedBy.length > 0
  const yes = await ask({
    title: statement ? `Undo this change to ${detail.name}?` : back ? `Undo your last save of ${detail.name}?` : `Save ${countOf(list.length)}?`, width: 680, danger: production,
    confirm: back ? (production ? 'Undo in production' : statement ? 'Undo the change' : 'Undo the save') : production ? 'Save to production' : 'Save',
    body: (
      <>
        <p>{production && <><strong>{profile.name}</strong> is marked as production. </>}{back && (removes ? 'This takes out the rows that were added. ' : 'This puts the rows back as they were. ')}{getState().connected[profile.id]?.atomic === false ? `These run one after the other, because ${profile.engine === 'elastic' ? 'Elasticsearch has no transactions' : profile.engine === 'cassandra' ? 'Cassandra has no transactions' : profile.engine === 'kafka' ? 'Kafka takes each message on its own' : profile.engine === 'qdrant' ? 'Qdrant has no transactions' : profile.engine === 'couch' ? 'CouchDB has no transactions' : profile.engine === 'influx' ? 'InfluxDB has no transactions' : profile.engine === 'cosmos' ? 'Azure Cosmos DB only saves items of one partition together' : 'this MongoDB server has no replica set'}. If one fails, the ones before it stay.` : `These run together. If one fails, none are saved${back ? ', and that happens when someone changed a row after you' : ''}.`}</p>
        {removes && detail.referencedBy.length > 0 && <p className="muted">Rows of other tables that now point to them can stop this, or be deleted along with them.</p>}
        {cascades && <p className="muted">Rows of other tables that were deleted along with these do not come back.</p>}
        <Sql className="block tall" engine={profile.engine} text={sql.slice(0, 200).map((s) => (!isSql(profile.engine) && profile.engine !== 'mongodb' && profile.engine !== 'firestore' && profile.engine !== 'cassandra' && profile.engine !== 'dynamo' && profile.engine !== 'cosmos' && profile.engine !== 'influx' && profile.engine !== 'neo4j' ? s : `${s};`)).join('\n') + (sql.length > 200 ? `\n${profile.engine === 'redis' || profile.engine === 'elastic' || profile.engine === 'couch' || profile.engine === 'qdrant' ? '#' : profile.engine === 'firestore' ? '//' : '--'} and ${sql.length - 200} more` : '')} />
      </>
    ),
  })
  if (!yes) return null
  started(true)
  try {
    return await api.applyChanges(profile.id, tab, database, detail.schema, detail.name, list)
  } catch (e) {
    const said = errorInfo(e)
    const broken = brokenCheck(said.message, detail.checks)
    const info = broken && !said.hint ? { ...said, hint: `Every row has to keep this: ${broken.sql}` } : said
    await ask({ title: back ? 'The rows were not put back' : 'Your changes were not saved', width: 560, confirm: 'OK', body: <ErrorPanel error={info} /> })
    return null
  } finally {
    started(false)
  }
}
