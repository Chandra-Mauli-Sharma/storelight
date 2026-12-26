import { useEffect, useRef, useState, type ReactElement } from 'react'
import { firstJoin, MOST_COMBINED, tableName, type CombinedTable } from '../../shared/combine'
import type { DbErrorInfo, ExportRequest, ProfileSummary } from '../../shared/types'
import { connect, formatCount } from './actions'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, getState, loadObjects, newQuery, refreshObjects, setState, toast, useApp } from './state'

export interface CombineSource {
  connectionId: string
  database: string
  source: ExportRequest['source']
  /** A name for the table. */
  name: string
}

/** Copies a table or result to a database on this computer, where it can be joined with those of other databases. */
export function CombineDialog({ from, onClose }: { from: CombineSource; onClose: () => void }): ReactElement {
  const [places, setPlaces] = useState<ProfileSummary[]>([])
  const [into, setInto] = useState('')
  const [name, setName] = useState('Combined data')
  const [table, setTable] = useState(tableName(from.name))
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const job = useRef('')
  const owner = useApp((s) => s.profiles.find((p) => p.id === from.connectionId))
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setProgress(p.rows) }), [])
  useEffect(() => {
    void attempt(() => api.combinedTables()).then((all) => {
      const newest = new Map<string, number>()
      for (const c of all ?? []) newest.set(c.connection, Math.max(newest.get(c.connection) ?? 0, c.at))
      const found = getState().profiles.filter((p) => newest.has(p.id)).sort((a, b) => newest.get(b.id)! - newest.get(a.id)!)
      setPlaces(found)
      setInto(found[0]?.id ?? '')
    })
  }, [])

  const start = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setError(null)
    setProgress(0)
    try {
      const done = await api.combine(from.connectionId, from.database, { jobId: job.current, source: from.source, table, into: into || null, name })
      setState({ profiles: await api.listProfiles() })
      await connect(done.profile.id)
      // The list in the sidebar may be open already.
      if (into) void refreshObjects(done.profile.id)
      else void loadObjects(done.profile.id, 'main', 'main', true).catch(() => {})
      newQuery({ title: done.tables.length > 1 ? 'Join' : done.made.table, connectionId: done.profile.id, database: 'main', sql: firstJoin(done.tables, done.made.table) })
      toast(done.tables.length > 1 ? `Added ${done.made.table}, ${formatCount(done.made.rows)} rows. Run the query to join them` : `Added ${done.made.table}, ${formatCount(done.made.rows)} rows. Now add a table or result of another database the same way`, 'good')
      if (done.made.cut) toast(`${done.made.table} has only the first ${formatCount(MOST_COMBINED)} rows. Filter it first to get the ones you need.`)
      onClose()
    } catch (e) {
      const info = errorInfo(e)
      setProgress(null)
      if (info.code !== 'CANCELLED') setError(info)
    }
  }
  const busy = progress !== null
  return (
    <Modal title="Combine with other data" width={520} onClose={() => { if (busy) void api.cancelExport(job.current); onClose() }} footer={
      <>
        {busy && <span className="muted" role="status">{formatCount(progress)} rows</span>}
        <span className="grow" />
        <button onClick={() => (busy ? void api.cancelExport(job.current) : onClose())}>{busy ? 'Stop' : 'Cancel'}</button>
        <button className="primary" disabled={busy || !table.trim() || (!into && !name.trim())} onClick={() => void start()}>{busy ? 'Reading' : 'Add'}</button>
      </>
    }>
      <form className="connection-form" onSubmit={(e) => { e.preventDefault(); if (!busy) void start() }}>
        <button type="submit" hidden />
        <p className="muted">Its rows are copied to a database on this computer. Add tables and results of your other databases to the same place, and one query can join them all. {owner?.name ?? 'The database'} is only read.</p>
        <label className="field"><span>Put it in</span>
          <select value={into} disabled={busy} onChange={(e) => setInto(e.target.value)}>
            {places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            <option value="">A new place</option>
          </select>
        </label>
        {!into && <label className="field"><span>Name of the place</span><input value={name} disabled={busy} onChange={(e) => setName(e.target.value)} /></label>}
        <label className="field"><span>Name of the table there</span><input autoFocus className="mono" spellCheck={false} value={table} disabled={busy} onChange={(e) => setTable(e.target.value)} onBlur={() => { if (table.trim()) setTable(tableName(table)) }} /></label>
        {owner?.environment === 'production' && <p className="muted">These are rows of a production database. The copy stays on this computer until you remove its connection.</p>}
        {error && <ErrorPanel error={error} />}
      </form>
    </Modal>
  )
}

const sourceOf = (c: CombinedTable): string => ('sql' in c.from.source ? 'a query' : c.from.source.browse.table)

/** Reads every table of a place for combined data again. */
export async function combineAgain(profile: ProfileSummary, tables: CombinedTable[]): Promise<void> {
  for (const id of new Set(tables.map((t) => t.from.connectionId))) {
    if (!getState().profiles.some((p) => p.id === id)) continue
    if (!(await connect(id))) return
  }
  if (!(await connect(profile.id))) return
  toast(`Reading ${tables.length === 1 ? sourceOf(tables[0]!) : `${tables.length} tables`} again`)
  const done = await attempt(() => api.combineAgain(profile.id, crypto.randomUUID()))
  if (!done) return
  if (done.tables) toast(`${done.tables === 1 ? 'One table is' : `${done.tables} tables are`} up to date, ${formatCount(done.rows)} rows`, 'good')
  for (const p of done.problems) toast(`${p.table} stays as it was. ${p.message}`, 'bad')
  void refreshObjects(profile.id)
}
