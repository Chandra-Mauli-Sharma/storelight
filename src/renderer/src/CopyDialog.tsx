import { useEffect, useRef, useState, type ReactElement } from 'react'
import { copyReport } from '../../shared/convert'
import type { CopyResult, DbErrorInfo, ProfileSummary, Subset, SubsetReport } from '../../shared/types'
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
  /** Starts with some rows and what belongs to them, not with whole tables. */
  piece?: true
  /** Everything of it: tables, keys and views, and both sides compared afterwards. */
  whole?: true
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

  const [personal, setPersonal] = useState(() => source.piece || getState().settings.veil)
  const [piece, setPiece] = useState(!!source.piece)
  const [first, setFirst] = useState(source.table ?? '')
  const [count, setCount] = useState('500')
  const [where, setWhere] = useState('')
  const [children, setChildren] = useState(true)
  const [plan, setPlan] = useState<SubsetReport | null>(null)
  const [views, setViews] = useState(!!source.whole)
  const [check, setCheck] = useState(true)
  const [changes, setChanges] = useState<CopyResult[] | null>(null)
  const root = first || tables[0] || ''
  const subset: Subset = { table: root, count: Number(count), children, ...(where.trim() ? { where: where.trim() } : {}) }
  const pieceReady = !!root && Number.isInteger(subset.count) && subset.count > 0 && subset.count <= 50_000
  useEffect(() => setPlan(null), [first, count, where, children, piece])
  const look = async (): Promise<void> => {
    job.current = crypto.randomUUID()
    setError(null)
    setProgress('Finding the rows')
    try {
      setPlan(await api.pickSubset(source.profile.id, catalogDatabase(source.profile.id, source.database), source.schema, subset, job.current))
    } catch (e) {
      const info = errorInfo(e)
      if (info.code === 'STOPPED') toast(info.message)
      else setError(info)
    } finally { setProgress(null) }
  }
  const withRows = piece || !structureOnly
  const compared = check && withRows && !piece && !personal
  const start = async (planned = false): Promise<void> => {
    job.current = crypto.randomUUID()
    setError(null)
    setProgress(planned ? 'Looking at the tables' : '')
    try {
      const done = await api.copyTables(source.profile.id, catalogDatabase(source.profile.id, source.database), source.schema, {
        jobId: job.current, tables: piece ? [] : tables.filter((t) => chosen.has(t)), existing, structureOnly: structureOnly && !piece, ...(piece ? { subset } : {}), ...(personal ? { personal: true } : {}),
        ...(views && !piece && !source.table ? { views: true } : {}), ...(compared ? { check: true } : {}), ...(planned ? { plan: true } : {}),
        target: { ...target, database: catalogDatabase(target.connectionId, target.database) || (profile?.engine === 'mysql' ? target.database : '') },
      })
      if (planned) return setChanges(done)
      const copied = done.filter((r) => r.status === 'copied')
      if (copied.length === done.length && !done.some((r) => r.notes.length || r.differs?.length)) {
        const made = done.filter((r) => r.kind).length
        toast(`Copied ${copied.length === 1 ? copied[0]!.table : `${formatCount(copied.length - made)} tables${made ? ` and ${made === 1 ? 'a view' : `${formatCount(made)} views`}` : ''}`} to ${profile!.name}, ${formatCount(copied.reduce((n, r) => n + r.rows, 0))} rows${compared ? ', the same on both sides' : ''}`, 'good')
        return onClose()
      }
      setResults(done)
    } catch (e) {
      const info = errorInfo(e)
      if (info.code === 'STOPPED') toast(info.message)
      else setError(info)
    } finally {
      setProgress(null)
      if (!planned) void refreshObjects(target.connectionId)
    }
  }
  useEffect(() => setChanges(null), [target, chosen, views, structureOnly, existing])

  const busy = progress !== null
  const from = source.profile.engine === 'sqlite' ? source.profile.name : source.schema
  const other = profile && profile.engine !== source.profile.engine
  const toggle = (name: string): void => setChosen((s) => { const next = new Set(s); if (!next.delete(name)) next.add(name); return next })
  const WORD = { copied: 'Copied', skipped: 'Left alone', failed: 'Not copied' }
  if (results) {
    return (
      <Modal title="Copied with remarks" width={620} onClose={onClose} footer={<><button onClick={() => void attempt(async () => { const path = await api.saveText(`${from} to ${profile?.name ?? 'another database'}.md`, copyReport(results, `${source.profile.name}, ${from}`, `${profile?.name ?? ''}, ${target.schema}`, new Date())); if (path) toast('Saved the report', 'good') })}>Save the report…</button><span className="grow" /><button className="primary" onClick={onClose}>Done</button></>}>
        <div className="copy-tables" style={{ maxHeight: 420 }}>
          {results.map((r) => (
            <div key={r.table} className="result">
              <strong>{r.table}</strong><span className={r.status === 'copied' ? 'good' : r.status === 'failed' ? 'bad' : 'muted'}>{r.kind && r.status === 'copied' ? 'View made' : r.kind && r.status === 'failed' ? 'View not made' : WORD[r.status]}{r.status === 'copied' && !r.kind ? `, ${formatCount(r.rows)} ${r.rows === 1 ? 'row' : 'rows'}` : ''}{r.differs && !r.differs.length ? ', the same on both sides' : ''}</span>
              {r.error && <span className="small bad">{r.error}</span>}
              {r.kind && r.status === 'failed' && <span className="small muted">Its query uses something that {profile?.name ?? 'the other database'} does not have. The report holds it, to write it again.</span>}
              {r.differs?.map((n) => <span key={n} className="small bad">Not the same: {n}</span>)}
              {r.notes.map((n) => <span key={n} className="small muted">{n}</span>)}
            </div>
          ))}
        </div>
      </Modal>
    )
  }
  return (
    <Modal title={source.piece ? `Copy a small piece of ${from}` : source.table ? `Copy ${source.table}` : source.whole ? `Move ${from} to another database` : `Copy tables from ${from}`} width={620} onClose={() => { if (!busy) onClose() }} footer={
      <>
        {busy && <span className="exporting" role="status"><span className="spinner" /> {progress || 'Copying'}</span>}
        <span className="grow" />
        {busy ? <button onClick={() => void api.cancelExport(job.current)}>Stop</button> : <button onClick={onClose}>Cancel</button>}
        <button className={production ? 'danger' : 'primary'} disabled={busy || (piece ? !pieceReady : !chosen.size) || !target.schema || profile?.readOnly || (production && typed !== profile.name)} onClick={() => void start()}>
          {source.whole && !piece ? 'Move' : 'Copy'} {piece ? 'this piece' : chosen.size === 1 ? 'table' : `${formatCount(chosen.size)} tables`}
        </button>
      </>
    }>
      <div className="copy-to">
        <SidePicker label="To" side={target} busy={busy} onChange={(s) => { setTarget(s); setTyped(''); setError(null) }} />
        <label className="field"><span>What to copy</span>
          <select value={piece ? 'piece' : 'all'} disabled={busy} onChange={(e) => { setPiece(e.target.value === 'piece'); if (e.target.value === 'piece') setPersonal(true) }}>
            <option value="all">{source.table ? 'The whole table' : 'Whole tables'}</option><option value="piece">A small piece: some rows, with what belongs to them</option>
          </select>
        </label>
        {piece && (
          <>
            <div className="piece-row">
              <label className="field"><span>Rows</span><input type="number" min={1} max={50000} value={count} disabled={busy} onChange={(e) => setCount(e.target.value)} /></label>
              <label className="field grow"><span>The newest of</span><select value={root} disabled={busy || !!source.table} onChange={(e) => setFirst(e.target.value)}>{tables.map((t) => <option key={t}>{t}</option>)}</select></label>
            </div>
            <label className="field"><span>Only rows where (optional)</span><input value={where} disabled={busy} spellCheck={false} placeholder="status = 'paid'" onChange={(e) => setWhere(e.target.value)} /></label>
            <label className="check"><input type="checkbox" checked={children} disabled={busy} onChange={(e) => setChildren(e.target.checked)} />Also rows that point at these, such as the items of an order</label>
            <p className="muted small">Every row that these point at comes along, such as the customer of an order, so nothing is left hanging.</p>
            {plan && (
              <div className="copy-tables plan" role="status" aria-label="What will be copied">
                {plan.tables.map((t) => <div key={t.name}><strong>{t.name}</strong><span className="muted">{formatCount(t.rows)} {t.rows === 1 ? 'row' : 'rows'}{t.guessed ? ', found by the name of a column' : ''}</span></div>)}
                {!plan.tables.length && <div className="muted">No rows match.</div>}
              </div>
            )}
            <div><button disabled={busy || !pieceReady} onClick={() => void look()}>See what will be copied</button></div>
          </>
        )}
        {!source.table && !piece && (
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
        {!piece && !source.table && <label className="check"><input type="checkbox" checked={views} disabled={busy} onChange={(e) => setViews(e.target.checked)} />Views as well</label>}
        {!piece && <label className="check"><input type="checkbox" checked={structureOnly} disabled={busy} onChange={(e) => setStructureOnly(e.target.checked)} />Only the structure, without rows</label>}
        {(piece || !structureOnly) && <label className="check"><input type="checkbox" checked={personal} disabled={busy} onChange={(e) => setPersonal(e.target.checked)} />Replace personal data with made-up values</label>}
        {(piece || !structureOnly) && personal && <p className="muted small">Names, email addresses, phone numbers and the like are found by the names of columns and the look of values. The same person gets the same made-up values in every table. Free text, such as notes, is copied as it is.</p>}
        {withRows && !piece && !personal && <label className="check"><input type="checkbox" checked={check} disabled={busy} onChange={(e) => setCheck(e.target.checked)} />Compare both sides afterwards: the rows, the values of each column, and what the numbers add up to</label>}
        {profile?.readOnly && <p className="bad small">{profile.name} is read-only.</p>}
        {other && <p className="muted small">These are two kinds of database, so types are translated and foreign keys are made again. Special indexes, triggers, procedures and defaults that mean nothing there are left out, and you are told which.</p>}
        {other && !piece && (
          <>
            {changes && (
              <div className="copy-tables plan-notes" role="status" aria-label="What changes on the way">
                {changes.filter((r) => r.types?.length || r.notes.length).map((r) => (
                  <div key={r.table} className="result"><strong>{r.table}</strong>{r.kind && <span className="muted">View</span>}
                    {r.types?.map((n) => <span key={n} className="small muted">{n}</span>)}
                    {r.notes.map((n) => <span key={n} className="small">{n}</span>)}
                  </div>
                ))}
                {!changes.some((r) => r.types?.length || r.notes.length) && <div className="muted">Everything can be carried over as it is.</div>}
              </div>
            )}
            <div><button disabled={busy || !chosen.size || !target.schema} onClick={() => void start(true)}>See what changes on the way</button></div>
          </>
        )}
        <p className="muted small">Each table is copied in full or not at all.{source.whole ? ` ${from} stays as it is.` : ''}</p>
        {production && <label className="field"><span>This writes to production. Type <strong>{profile.name}</strong> to continue</span><input value={typed} disabled={busy} onChange={(e) => setTyped(e.target.value)} /></label>}
      </div>
      {error && <ErrorPanel error={error} />}
    </Modal>
  )
}
