import { useEffect, useRef, useState, type ReactElement } from 'react'
import { rowsScript, type RowsReport, type RowStatus } from '../../shared/compareRows'
import type { DbErrorInfo } from '../../shared/types'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { SidePicker, type Side } from './CompareTab'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, loadObjects, newQuery, useApp, type CompareTab as Tab } from './state'

const SHOWN = 500
const CHOICE = { missing: 'Add', different: 'Change', extra: 'Delete' }
const STATUS = { missing: 'Missing', different: 'Different', extra: 'Extra' }
const TONE = { missing: 'good', different: 'warn', extra: 'bad' }

/** Compares the rows of two tables, and writes the SQL that makes one like the other. */
export function CompareRowsTab({ tab, table, active }: { tab: Tab; table: string; active: boolean }): ReactElement {
  const [target, setTarget] = useState<Side>({ connectionId: tab.connectionId, database: '', schema: '', ...tab.against })
  const [tables, setTables] = useState<string[]>([])
  const [other, setOther] = useState('')
  const [found, setFound] = useState<RowsReport | null>(null)
  const [ignore, setIgnore] = useState<string[]>([])
  const [chosen, setChosen] = useState<Set<RowStatus>>(new Set(['missing', 'different']))
  const [progress, setProgress] = useState<string | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const job = useRef('')
  const source = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const targetName = useApp((s) => s.profiles.find((p) => p.id === target.connectionId)?.name)
  const engine = source?.engine
  const busy = progress !== null
  const reset = (): void => { setFound(null); setError(null) }

  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setProgress(`${p.note}, ${formatCount(p.rows)} rows`) }), [])
  useEffect(() => {
    setTables([])
    setOther('')
    if (!target.schema) return
    let current = true
    void attempt(() => loadObjects(target.connectionId, target.database, target.schema)).then((all) => {
      if (!current) return
      const names = (all ?? []).filter((o) => o.kind === 'table').map((o) => o.name)
      setTables(names)
      setOther(names.find((n) => n === table) ?? names.find((n) => n.toLowerCase() === table.toLowerCase()) ?? '')
    })
    return () => { current = false }
  }, [target.connectionId, target.database, target.schema])

  const self = target.connectionId === tab.connectionId && target.database === tab.database && target.schema === tab.schema && other === table
  const ready = other !== '' && !self
  const compare = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setProgress('')
    setError(null)
    try {
      const report = await api.compareRows(tab.connectionId, catalogDatabase(tab.connectionId, tab.database), tab.schema, table, {
        jobId: job.current, ignore, target: { ...target, database: catalogDatabase(target.connectionId, target.database), table: other },
      })
      setFound(report)
      setChosen(new Set(['missing', 'different']))
    } catch (e) {
      setFound(null)
      setError(errorInfo(e))
    } finally {
      setProgress(null)
    }
  }
  useCommands({ refresh: () => { if (ready && !busy) void compare() } }, active)

  const { counts, rows, columns = [] } = found ?? {}
  const total = counts ? counts.missing + counts.different + counts.extra : 0
  const picked = counts ? [...chosen].reduce((n, s) => n + counts[s], 0) : 0
  const open = (): void => {
    if (!found || !engine) return
    try {
      newQuery({ title: `Update ${other}`, connectionId: target.connectionId, database: target.database, whole: true, sql: rowsScript(found, chosen, engine) })
    } catch (e) {
      setError(errorInfo(e))
    }
  }
  const text = (v: string | null | undefined): ReactElement => (v === null || v === undefined ? <span className="muted">NULL</span> : <>{v.length > 200 ? `${v.slice(0, 200)}…` : v}</>)
  const free = found?.detail.columns.filter((c) => !c.generated && !c.autoIncrement && !found.detail.rowKey.includes(c.name) && (columns.includes(c.name) || ignore.includes(c.name))) ?? []

  return (
    <div className="tab-body">
      <div className="compare-sides">
        <SidePicker label="Make this" side={target} engine={engine} busy={busy} onChange={(s) => { setTarget(s); setIgnore([]); reset() }} />
        <select aria-label="Make this: table" value={other} disabled={busy || !tables.length} onChange={(e) => { setOther(e.target.value); setIgnore([]); reset() }}>
          {!other && <option value="">Choose a table</option>}
          {tables.map((t) => <option key={t}>{t}</option>)}
        </select>
        <span><span className="muted">like</span> <strong>{table}</strong> <span className="muted">in {source?.engine === 'sqlite' ? source.name : `${source?.name}, ${tab.database === tab.schema ? tab.schema : `${tab.database}.${tab.schema}`}`}</span></span>
        <span className="grow" />
        {busy ? <><span role="status" className="muted">{progress || 'Comparing'}</span><button onClick={() => void api.cancelExport(job.current)}>Stop</button></>
          : <button className="primary" disabled={!ready} onClick={() => void compare()}>Compare</button>}
      </div>
      {error && <ErrorPanel error={error} />}
      {found && free.length > 0 && (
        <div className="row-choices">
          <span className="muted">Columns to compare</span>
          {free.map((c) => <label key={c.name} className="check"><input type="checkbox" checked={!ignore.includes(c.name)} disabled={busy} onChange={(e) => setIgnore(e.target.checked ? ignore.filter((n) => n !== c.name) : [...ignore, c.name])} />{c.name}</label>)}
          {free.some((c) => columns.includes(c.name) === ignore.includes(c.name)) && <span className="warn">Compare again to use this choice</span>}
        </div>
      )}
      {found?.notes.map((n) => <p key={n} className="muted small" style={{ margin: '6px 14px 0' }}>{n}.</p>)}
      {!found || !counts ? !error && <p className="empty">{busy ? 'Reading both tables' : self ? 'This is the same table. Choose another one.' : engine === 'mongodb' ? 'Choose the collection that should become like this one. Documents are matched by their _id. Nothing changes until you run the commands.' : engine === 'clickhouse' ? 'Choose the table that should become like this one. Rows are matched by the columns that the table is sorted by, or whole when those repeat. Nothing changes until you run the SQL.' : 'Choose the table that should become like this one. Rows are matched by their primary key. Nothing changes until you run the SQL.'}</p>
        : !total ? <p className="empty">The rows are the same. {formatCount(counts.same)} compared.</p> : (
          <>
            <div className="row-choices">
              {(['missing', 'different', 'extra'] as const).filter((s) => counts[s] > 0).map((s) => (
                <label key={s} className="check"><input type="checkbox" checked={chosen.has(s)} onChange={() => setChosen((c) => { const next = new Set(c); if (!next.delete(s)) next.add(s); return next })} />
                  {CHOICE[s]} {formatCount(counts[s])} <span className={TONE[s]}>{STATUS[s].toLowerCase()}</span>
                </label>
              ))}
            </div>
            {!rows ? <p className="empty">Too many rows differ to list them or to write SQL for them. Copying the whole table is quicker.</p> : (
              <div className="row-diffs">
                <table>
                  <thead><tr><th /><>{columns.map((c) => <th key={c}>{c}</th>)}</></tr></thead>
                  <tbody>
                    {rows.slice(0, SHOWN).map((r, i) => (
                      <tr key={i}>
                        <td className={TONE[r.status]}>{STATUS[r.status]}</td>
                        {columns.map((c, x) => <td key={c}>{r.want && r.have && r.want[x] !== r.have[x] ? <><del>{text(r.have[x])}</del> <ins>{text(r.want[x])}</ins></> : text((r.want ?? r.have)![x])}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <footer className="toolbar statusbar">
              <span>{formatCount(total)} {total === 1 ? 'row differs' : 'rows differ'}, {formatCount(counts.same)} the same{rows && rows.length > SHOWN ? `. The first ${SHOWN} are shown, and the SQL has all of them` : ''}</span>
              <span className="grow" />
              <button className="primary" disabled={!rows || !picked || busy} onClick={open}>{engine === 'mongodb' ? `Write commands for ${targetName}, ${formatCount(picked)} ${picked === 1 ? 'document' : 'documents'}` : `Write SQL for ${targetName}, ${formatCount(picked)} ${picked === 1 ? 'row' : 'rows'}`}</button>
            </footer>
          </>
        )}
    </div>
  )
}
