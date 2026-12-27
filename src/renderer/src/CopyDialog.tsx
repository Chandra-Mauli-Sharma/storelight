import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { CopyResult, DbErrorInfo, ProfileSummary } from '../../shared/types'
import { formatCount } from './actions'
import { SidePicker, type Side } from './CompareTab'
import { Modal } from './dialogs'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, getState, loadObjects, refreshObjects, toast, useApp } from './state'

export interface CopySource {
  profile: ProfileSummary
  database: string
  schema: string
  /** The one table to copy. Without it, the person picks from all of them. */
  table?: string
}

/** Copies tables with their rows into another database, also into one of another kind. */
export function CopyDialog({ source, onClose }: { source: CopySource; onClose: () => void }): ReactElement {
  const [tables, setTables] = useState<string[]>(source.table ? [source.table] : [])
  const [chosen, setChosen] = useState<Set<string>>(new Set(source.table ? [source.table] : []))
  const [target, setTarget] = useState<Side>({ connectionId: '', database: '', schema: '' })
  const [existing, setExisting] = useState<'skip' | 'add'>('skip')
  const [structureOnly, setStructureOnly] = useState(false)
  const [typed, setTyped] = useState('')
  const [progress, setProgress] = useState<string | null>(null)
  const [results, setResults] = useState<CopyResult[] | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const job = useRef('')
  const profile = useApp((s) => s.profiles.find((p) => p.id === target.connectionId))
  const production = profile?.environment === 'production'
  useEffect(() => window.bridge.onExportProgress((p) => { if (p.jobId === job.current) setProgress(`${p.note}, ${formatCount(p.rows)} rows`) }), [])
  useEffect(() => {
    if (source.table) return
    void attempt(() => loadObjects(source.profile.id, source.database, source.schema)).then((all) => {
      const names = (all ?? []).filter((o) => o.kind === 'table').map((o) => o.name)
      setTables(names)
      setChosen(new Set(names))
    })
  }, [])

  const [personal, setPersonal] = useState(() => getState().settings.veil)
  const start = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setError(null)
    setProgress('')
    try {
      const done = await api.copyTables(source.profile.id, catalogDatabase(source.profile.id, source.database), source.schema, {
        jobId: job.current, tables: tables.filter((t) => chosen.has(t)), existing, structureOnly, ...(personal ? { personal: true } : {}),
        target: { ...target, database: catalogDatabase(target.connectionId, target.database) || (profile?.engine === 'mysql' ? target.database : '') },
      })
      const copied = done.filter((r) => r.status === 'copied')
      if (copied.length === done.length && !done.some((r) => r.notes.length)) {
        toast(`Copied ${copied.length === 1 ? copied[0]!.table : `${formatCount(copied.length)} tables`} to ${profile!.name}, ${formatCount(copied.reduce((n, r) => n + r.rows, 0))} rows`, 'good')
        return onClose()
      }
      setResults(done)
    } catch (e) {
      const info = errorInfo(e)
      if (info.code === 'STOPPED') toast(info.message)
      else setError(info)
    } finally {
      setProgress(null)
      void refreshObjects(target.connectionId)
    }
  }

  const busy = progress !== null
  const from = source.profile.engine === 'sqlite' ? source.profile.name : source.schema
  const other = profile && profile.engine !== source.profile.engine
  const toggle = (name: string): void => setChosen((s) => { const next = new Set(s); if (!next.delete(name)) next.add(name); return next })
  const WORD = { copied: 'Copied', skipped: 'Left alone', failed: 'Not copied' }
  if (results) {
    return (
      <Modal title="Copied with remarks" width={620} onClose={onClose} footer={<><span className="grow" /><button className="primary" onClick={onClose}>Done</button></>}>
        <div className="copy-tables" style={{ maxHeight: 420 }}>
          {results.map((r) => (
            <div key={r.table} className="result">
              <strong>{r.table}</strong><span className={r.status === 'copied' ? 'good' : r.status === 'failed' ? 'bad' : 'muted'}>{WORD[r.status]}{r.status === 'copied' ? `, ${formatCount(r.rows)} ${r.rows === 1 ? 'row' : 'rows'}` : ''}</span>
              {r.error && <span className="small bad">{r.error}</span>}
              {r.notes.map((n) => <span key={n} className="small muted">{n}</span>)}
            </div>
          ))}
        </div>
      </Modal>
    )
  }
  return (
    <Modal title={source.table ? `Copy ${source.table}` : `Copy tables from ${from}`} width={620} onClose={() => { if (!busy) onClose() }} footer={
      <>
        {busy && <span className="exporting" role="status"><span className="spinner" /> {progress || 'Copying'}</span>}
        <span className="grow" />
        {busy ? <button onClick={() => void api.cancelExport(job.current)}>Stop</button> : <button onClick={onClose}>Cancel</button>}
        <button className={production ? 'danger' : 'primary'} disabled={busy || !chosen.size || !target.schema || profile?.readOnly || (production && typed !== profile.name)} onClick={() => void start()}>
          Copy {chosen.size === 1 ? 'table' : `${formatCount(chosen.size)} tables`}
        </button>
      </>
    }>
      <div className="copy-to">
        <SidePicker label="To" side={target} busy={busy} onChange={(s) => { setTarget(s); setTyped(''); setError(null) }} />
        {!source.table && (
          <div>
            <label className="check"><input type="checkbox" checked={chosen.size === tables.length && tables.length > 0} disabled={busy} onChange={(e) => setChosen(new Set(e.target.checked ? tables : []))} />Every table</label>
            <div className="copy-tables">{tables.map((t) => <label key={t}><input type="checkbox" checked={chosen.has(t)} disabled={busy} onChange={() => toggle(t)} />{t}</label>)}</div>
          </div>
        )}
        <label className="field"><span>If a table is already there</span>
          <select value={existing} disabled={busy} onChange={(e) => setExisting(e.target.value as 'skip' | 'add')}>
            <option value="skip">Leave it alone</option><option value="add">Add the rows to it</option>
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={structureOnly} disabled={busy} onChange={(e) => setStructureOnly(e.target.checked)} />Only the structure, without rows</label>
        {!structureOnly && <label className="check"><input type="checkbox" checked={personal} disabled={busy} onChange={(e) => setPersonal(e.target.checked)} />Replace personal data with made-up values</label>}
        {!structureOnly && personal && <p className="muted small">Names, email addresses, phone numbers and the like are found by the names of columns and the look of values. The same person gets the same made-up values in every table. Free text, such as notes, is copied as it is.</p>}
        {profile?.readOnly && <p className="bad small">{profile.name} is read-only.</p>}
        {other && <p className="muted small">These are two kinds of database, so types are translated. Foreign keys, special indexes and defaults that mean nothing there are left out, and you are told which.</p>}
        <p className="muted small">Each table is copied in full or not at all.</p>
        {production && <label className="field"><span>This writes to production. Type <strong>{profile.name}</strong> to continue</span><input value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} /></label>}
      </div>
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
