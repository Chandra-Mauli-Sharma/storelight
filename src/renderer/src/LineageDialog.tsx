import { useEffect, useMemo, useState, type ReactElement } from 'react'
import type { Dashboard } from '../../shared/dashboard'
import { columnsRead, traceQuery, type Definition, type Made, type Origin } from '../../shared/lineage'
import type { Notebook } from '../../shared/notebook'
import type { Schedule } from '../../shared/schedule'
import { isRelational, type DbErrorInfo, type ProfileSummary, type SavedQuery } from '../../shared/types'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { useKnown } from './known'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { catalogDatabase, newQuery, openDashboard, openNotebook, openTable } from './state'

type About = { schema: string; table: string; column?: string } | { sql: string; column: number; name: string }
interface Kept { queries: SavedQuery[]; dashboards: Dashboard[]; notebooks: Notebook[]; schedules: Schedule[] }
interface Use { key: string; group: string; name: string; note?: string; columns: string[]; every: boolean; open?: () => void }

const plural = (kind: string): string => `${kind[0]!.toUpperCase()}${kind.slice(1)}s`

/** Where a column comes from, and what reads a table or one of its columns. */
export function LineageDialog({ profile, database, about, onClose }: { profile: ProfileSummary; database: string; about: About; onClose: () => void }): ReactElement {
  const { engine } = profile
  const where = catalogDatabase(profile.id, database)
  const { names } = useKnown(profile.id, database, engine)
  const { catalog, keys } = names
  const [definitions, setDefinitions] = useState<{ all: Definition[]; left: number } | null>(null)
  const [kept, setKept] = useState<Kept | null>(null)
  const [column, setColumn] = useState('table' in about ? about.column ?? '' : '')
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const table = 'table' in about ? about : null
  const schema = table?.schema ?? catalog.main

  useEffect(() => {
    if (!schema) return
    let gone = false
    api.definitions(profile.id, where, schema).then((d) => { if (!gone) setDefinitions(d) }, (e: unknown) => { if (!gone) setError(errorInfo(e)) })
    return () => { gone = true }
  }, [schema])
  useEffect(() => {
    if (table) void Promise.all([api.savedQueries(), api.dashboards(), api.notebooks(), api.schedules()]).then(([queries, dashboards, notebooks, schedules]) => setKept({ queries, dashboards, notebooks, schedules }), () => setKept({ queries: [], dashboards: [], notebooks: [], schedules: [] }))
  }, [])

  const ready = definitions !== null && catalog.tables.length > 0
  const known = table && catalog.tables.find((t) => t.name === table.table && t.schema === table.schema)
  const own = table && definitions?.all.find((d) => d.name === table.table && d.kind.includes('view'))
  const made = useMemo(() => {
    if (!ready) return null
    if (!table) {
      const all = traceQuery((about as { sql: string }).sql, engine, catalog, definitions.all)
      return all && all.slice((about as { column: number }).column, (about as { column: number }).column + 1)
    }
    const all = own ? traceQuery(own.sql, engine, catalog, definitions.all, `${table.schema}.${table.table}`) : null
    // The names in the database are the ones that count, also when the text of the view gives none.
    return all && all.map((c, i) => ({ ...c, name: known?.columns.length === all.length ? known.columns[i]!.name : c.name }))
  }, [ready, definitions, catalog])

  const uses = useMemo((): Use[] => {
    if (!table || !known || !ready || !kept) return []
    const out: Use[] = []
    const target = { schema: table.schema, name: table.table }
    const add = (use: Omit<Use, 'columns' | 'every'>, sql: string): void => { const found = columnsRead(sql, engine, catalog, target); if (found) out.push({ ...use, ...found }) }
    for (const k of keys) {
      if (k.refTable === table.table) out.push({ key: `key/${k.table}/${k.columns.join()}`, group: 'Foreign keys', name: `${k.table}.${k.columns.join(', ')}`, columns: k.refColumns, every: false, open: () => openTable(profile.id, database, table.schema, k.table) })
    }
    definitions.all.forEach((d, i) => { if (d !== own) add({ key: `d${i}`, group: plural(d.kind), name: d.name, open: () => newQuery({ title: d.name, connectionId: profile.id, database, sql: d.sql }) }, d.sql) })
    const here = (id: string | null, db: string): boolean => id === profile.id && (db === database || db === '')
    for (const q of kept.queries) if (here(q.connectionId, q.database)) add({ key: q.id, group: 'Saved queries', name: q.name, open: () => newQuery({ title: q.name, connectionId: profile.id, database, sql: q.sql, savedId: q.id }) }, q.sql)
    for (const b of kept.dashboards) for (const c of b.cards) if (here(c.connectionId, c.database)) add({ key: c.id, group: 'Dashboards', name: b.name, note: c.title, open: () => openDashboard(b) }, c.sql)
    for (const n of kept.notebooks) if (here(n.connectionId, n.database)) for (const c of n.cells) if (c.kind === 'query') add({ key: c.id, group: 'Notebooks', name: n.name, open: () => openNotebook(n) }, c.text)
    for (const s of kept.schedules) if (here(s.connectionId, s.database)) add({ key: s.id, group: 'Schedules', name: s.name }, s.sql)
    return out
  }, [ready, kept, definitions, catalog, keys])

  const picked = column ? uses.filter((u) => u.every || u.columns.includes(column)) : uses
  const groups = [...new Set(picked.map((u) => u.group))]
  const go = (open: () => void) => () => { open(); onClose() }
  const title = table ? `${table.table}: where it is used` : `Where ${(about as { name: string }).name} comes from`
  return (
    <Modal title={title} width={640} onClose={onClose} footer={<><span className="muted small">{definitions && definitions.left > 0 ? `${definitions.left} views or routines could not be read. ` : ''}{table ? 'Queries that a program builds are not known here.' : ''}</span><span className="grow" /><button className="primary" onClick={onClose}>Close</button></>}>
      {error ? <ErrorPanel error={error} /> : !ready || (table && !kept) ? <p className="muted" role="status"><span className="spinner" /> Reading views, routines and triggers</p> : <div className="lineage">
        {table && known && <label className="field"><span>Column</span><select value={column} onChange={(e) => setColumn(e.target.value)}><option value="">The whole {own ? 'view' : 'table'}</option>{known.columns.map((c) => <option key={c.name}>{c.name}</option>)}</select></label>}
        {(own || !table) && <section aria-label="Comes from">
          {table && <h3>Comes from</h3>}
          {!made?.length ? <p className="muted">This could not be told from the text of the {own ? 'view' : 'query'}.</p>
            : <ul className="chain">{made.filter((c) => !column || c.name === column).map((c, i) => <li key={i}><strong>{c.name}</strong><MadeOf made={c} /></li>)}</ul>}
        </section>}
        {table && <section aria-label="Used by">
          <h3>Used by</h3>
          {!picked.length && <p className="muted">Nothing here reads {column ? `${table.table}.${column}` : table.table}: no key, view, routine, trigger, saved query, dashboard, notebook or schedule.</p>}
          {groups.map((g) => <div key={g}><h4>{g}</h4><ul>{picked.filter((u) => u.group === g).map((u) => (
            <li key={u.key}>
              {u.open ? <button className="link" onClick={go(u.open)}>{u.name}</button> : <span>{u.name}</span>}
              {u.note && <span className="muted"> {u.note}</span>}
              {!column && <span className="muted small">{u.every ? 'every column' : u.columns.join(', ')}</span>}
            </li>
          ))}</ul></div>)}
        </section>}
      </div>}
    </Modal>
  )
}

/** One step back, and the steps behind it. */
function MadeOf({ made }: { made: Made }): ReactElement {
  return (
    <>
      {made.how !== null && <code>{made.how.length > 300 ? `${made.how.slice(0, 299)}…` : made.how}</code>}
      {made.from.length > 0 && <ul>{made.from.map((o) => <Step key={`${o.schema}.${o.table}.${o.column}`} of={o} />)}</ul>}
      {!made.from.length && !made.unsure && <span className="muted small">made in the query itself</span>}
      {made.unsure && <span className="muted small">and something that could not be told</span>}
    </>
  )
}
const Step = ({ of }: { of: Origin }): ReactElement => <li><Icon name={of.view ? 'view' : 'table'} /><div><span>{of.table}.<strong>{of.column}</strong></span>{of.type && <span className="muted small">{of.type}</span>}{of.through && <MadeOf made={of.through} />}</div></li>

export const canTrace = (engine: ProfileSummary['engine']): boolean => isRelational(engine) || ['clickhouse', 'bigquery', 'snowflake', 'trino', 'redshift', 'databricks', 'hana', 'db2'].includes(engine)
