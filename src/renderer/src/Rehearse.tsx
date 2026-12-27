import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react'
import { isClipped, isFile, isRelational, type ApprovalRequest, type Cell, type Rehearsal, type RehearsedTable, type ResultColumn } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { catalogDatabase, profileOf, tableChanged, toast } from './state'
import { useVeil } from './veil'

const KINDS = { changed: 'Changed', added: 'Added', removed: 'Removed' } as const
const Value = ({ cell, most }: { cell: Cell; most: number }): ReactElement => {
  if (cell === null) return <i className="muted">NULL</i>
  const text = isClipped(cell) ? cell.preview : cell
  return text === '' ? <i className="muted">empty</i> : <>{text.length > most ? `${text.slice(0, most - 1)}…` : text}</>
}
const rows = (n: number): string => `${formatCount(n)} ${n === 1 ? 'row' : 'rows'}`

/** The rows of one table, before and after. */
export function Rows({ table }: { table: RehearsedTable }): ReactElement {
  const columns = useMemo(() => table.columns.map((name): ResultColumn => ({ name, type: '', kind: 'text' })), [table])
  const [before, after] = useMemo(() => [table.rows.map((r): Cell[] => r.before ?? []), table.rows.map((r): Cell[] => r.after ?? [])], [table])
  const [old, now] = [useVeil(columns, before, table.name), useVeil(columns, after, table.name)]
  // What changes comes right after the first column, which mostly says which row it is.
  const order = useMemo(() => [...new Set([0, ...[...columns.keys()].filter((i) => table.rows.some((r) => r.before && r.after && r.before[i] !== r.after[i])), ...columns.keys()])], [columns, table])
  return (
    <div className="affects-rows"><table>
      <thead><tr><th aria-label="What happens" /> {order.map((i) => <th key={i}>{table.columns[i]}</th>)}</tr></thead>
      <tbody>{table.rows.map((row, r) => (
        <tr key={r} data-kind={row.kind}><td>{KINDS[row.kind]}</td>{order.map((i) => {
          const [a, b] = [old.rows[r]?.[i] ?? null, now.rows[r]?.[i] ?? null]
          if (row.kind !== 'changed') return <td key={i}><Value cell={row.kind === 'added' ? b : a} most={80} /></td>
          return row.before![i] === row.after![i] ? <td key={i}><Value cell={a} most={80} /></td> : <td key={i} data-new><del><Value cell={a} most={24} /></del> <ins><Value cell={b} most={40} /></ins></td>
        })}</tr>
      ))}</tbody>
    </table></div>
  )
}

/** Every row that a rehearsed change reached, table by table. */
export function Rehearsed({ report }: { report: Rehearsal }): ReactElement {
  const nothing = !report.notes.length && report.tables.every((t) => !t.gap && !t.rows.length)
  return (
    <div className="rehearsed">
      {nothing && <p>No row changes.</p>}
      {report.tables.filter((t) => t.gap || t.rows.length > 0).map((t) => {
        const all = t.changed + t.added + t.removed
        const what = (['changed', 'added', 'removed'] as const).filter((k) => t[k]).map((k, i) => `${i ? formatCount(t[k]) : rows(t[k])} ${k}`).join(', ')
        return (
          <section key={`${t.schema}.${t.name}`} aria-label={t.name}>
            <h3>{t.name}{t.gap ? '' : `: ${what}`}{t.why && <span className="muted"> {t.why === 'trigger' ? 'by a trigger' : 'along with it'}</span>}</h3>
            {t.gap ? <p className="muted">{t.gap}</p> : <Rows table={t} />}
            {all > t.rows.length && <p className="muted small">The first {formatCount(t.rows.length)} are shown.</p>}
          </section>
        )
      })}
      {report.notes.map((n) => <p key={n} className="muted">{n}</p>)}
    </div>
  )
}

/** Runs a change and takes it back, then offers to make exactly that change. */
export function RehearseDialog({ connection, database, sql, onClose }: { connection: string; database: string; sql: string; onClose: () => void }): ReactElement {
  const profile = profileOf(connection)!
  const production = profile.environment === 'production'
  const place = <><strong>{profile.name}</strong>{database && !isFile(profile.engine) && <>, database <strong>{database}</strong></>}</>
  const [report, setReport] = useState<Rehearsal | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const [typed, setTyped] = useState('')
  // Open tabs of these tables read their rows again.
  const refresh = (r: Rehearsal): void => { for (const t of r.tables) if (t.rows.length || t.gap) void tableChanged(connection, catalogDatabase(connection, database), t.schema, t.name, t.name) }
  const work = async (what: () => Promise<Rehearsal | null>): Promise<void> => {
    setBusy(true)
    setProblem('')
    try { setReport(await what()) } catch (error) { setProblem(errorInfo(error).message) } finally { setBusy(false) }
  }
  const rehearse = (): Promise<void> => work(() => api.rehearse(connection, database, sql))
  useEffect(() => void rehearse(), [])
  const undo = (): Promise<void> => work(async () => {
    const count = await api.undoRehearsed(report!.token)
    toast(`Put back ${rows(count)}`, 'good')
    refresh(report!)
    onClose()
    return report
  })
  const applied = report?.applied
  return (
    <Modal title={applied ? 'Saved' : 'Rehearsal'} width={860} onClose={() => { if (!busy) onClose() }} footer={applied
      ? <>{report.canUndo && <button disabled={busy} onClick={() => void undo()}><Icon name="undo" />Undo this change</button>}<span className="grow" /><button className="primary" disabled={busy} onClick={onClose}>Close</button></>
      : <>
          <button disabled={busy} onClick={() => void rehearse()}>Rehearse again</button>
          <span className="grow" />
          <button disabled={busy} onClick={onClose}>Cancel</button>
          <button className={production ? 'danger' : 'primary'} data-deliberate disabled={busy || !report || (production && typed !== profile.name)} onClick={() => void work(async () => { const next = await api.applyRehearsed(report!.token); if (next.applied) refresh(next); return next })}>Save exactly this</button>
        </>}>
      <Sql className="block faster-sql" engine={profile.engine} text={sql} />
      {busy && <p className="muted" role="status"><span className="spinner" /> {report && !applied ? 'Working' : 'Running the change, then taking it back'}</p>}
      {report?.differs && <p className="risk">The data has changed since you looked, so this would do something else now. Nothing was saved. This is what it does now:</p>}
      {report && !busy && !report.differs && <p>{applied ? <>This is saved in {place}.</> : <>This is what happens in {place}. It ran there and was taken back, so nothing is saved yet.</>}</p>}
      {report && <Rehearsed report={report} />}
      {problem && <p className="bad" role="alert">{problem}</p>}
      {production && report && !applied && <label className="field"><span>{profile.name} is marked as production. Type <strong>{profile.name}</strong> to save</span><input value={typed} onChange={(e) => setTyped(e.target.value)} /></label>}
    </Modal>
  )
}

/** Offers the same for a change that an AI tool waits for. */
export function RehearseApproval({ request, children }: { request: ApprovalRequest; children?: ReactNode }): ReactElement | null {
  const [report, setReport] = useState<Rehearsal | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  if (!isRelational(profileOf(request.connectionId)?.engine ?? 'redis')) return <>{children}</>
  const rehearse = async (): Promise<void> => {
    setBusy(true)
    setProblem('')
    try { setReport(await api.rehearseApproval(request.id)) } catch (error) { setProblem(errorInfo(error).message) } finally { setBusy(false) }
  }
  return (
    <div className="rehearse-approval">
      {report ? <><p>It ran and was taken back. If you allow it, exactly this is saved, or nothing if the data has changed by then.</p><Rehearsed report={report} /></>
        : <>{children}<button type="button" disabled={busy} onClick={() => void rehearse()}>{busy ? <><span className="spinner" /> Rehearsing</> : 'Rehearse it and show every row'}</button></>}
      {problem && <p className="bad" role="alert">{problem}</p>}
    </div>
  )
}
