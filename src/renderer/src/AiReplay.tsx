import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import type { AiStep, HistoryEntry, ResultColumn } from '../../shared/types'
import { isClipped } from '../../shared/types'
import { formatCount } from './actions'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { Rows } from './Rehearse'
import { api } from './request'
import { Sql } from './Sql'
import { attempt, profileOf, toast } from './state'
import { useVeil } from './veil'

const clock = (at: number): string => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const rows = (n: number): string => `${formatCount(n)} ${n === 1 ? 'row' : 'rows'}`
const changes = (s: HistoryEntry): boolean => s.ok && (s.decision === 'approved' || s.decision === 'trusted')
const DID = (s: AiStep): string => (s.decision === 'declined' ? 'You declined it' : !s.ok ? 'It failed' : s.undo === 'done' ? 'Changed, then undone' : changes(s) ? `Changed ${rows(s.rows ?? 0)}` : s.rows === null ? 'Looked' : `Read ${rows(s.rows)}`)

/** What an AI tool did, one step after the other, with a way back to any of them. */
export function AiReplay({ onClose }: { onClose: () => void }): ReactElement {
  const [log, setLog] = useState<HistoryEntry[] | null>(null)
  const [chosen, setChosen] = useState('')
  const [steps, setSteps] = useState<AiStep[] | null>(null)
  const [at, setAt] = useState(0)
  const [busy, setBusy] = useState(false)
  const list = useRef<HTMLOListElement>(null)
  useEffect(() => { void attempt(() => api.aiLog()).then((l) => setLog((l ?? []).filter((h) => h.session))) }, [])
  const sessions = useMemo(() => [...Map.groupBy(log ?? [], (h) => h.session!)].map(([id, all]) => ({ id, name: all[0]!.source!, from: all.at(-1)!.at, count: all.length, changed: all.filter(changes).length })), [log])
  const session = chosen || sessions[0]?.id
  const load = async (to?: number): Promise<void> => {
    if (!session) return
    const next = await attempt(() => api.aiSteps(session))
    if (next) { setSteps(next); setAt(to ?? 0) }
  }
  useEffect(() => { setSteps(null); void load() }, [session])
  useEffect(() => { void list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' }) }, [at, steps])
  const step = steps?.[at]
  const go = (to: number): void => { if (steps) setAt(Math.min(steps.length - 1, Math.max(0, to))) }
  const keys = (e: KeyboardEvent): void => {
    const way = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key]
    if (!way || e.target instanceof HTMLSelectElement) return
    e.preventDefault()
    go(at + way)
  }
  const after = step ? steps!.slice(at) : []
  const possible = after.filter((s) => s.undo === 'possible')
  const stay = after.filter((s) => changes(s) && !s.undo)
  const back = async (): Promise<void> => {
    const places = [...new Set(possible.map((s) => s.connectionName))]
    const production = possible.some((s) => profileOf(s.connectionId)?.environment === 'production')
    const yes = await ask({
      title: `Go back to before step ${at + 1}?`, confirm: possible.length === 1 ? 'Undo the change' : `Undo ${possible.length} changes`, danger: production, width: 520, ...(production ? { typeToConfirm: places[0]! } : {}),
      body: <><p>This undoes {possible.length === 1 ? 'one change' : `${possible.length} changes`} in {places.join(', ')}, the newest first. If someone else has changed one of those rows since, it stops there and says so.</p>{stay.length > 0 && <p className="risk">{stay.length === 1 ? 'One other change' : `${stay.length} other changes`} in this part cannot be undone here and will stay.</p>}</>,
    })
    if (!yes) return
    setBusy(true)
    const done = await attempt(() => api.undoAiFrom(possible[0]!.id))
    if (done) toast(`Undid ${done.changes === 1 ? 'one change' : `${done.changes} changes`}, ${rows(done.rows)}`, 'good')
    await load(at)
    setBusy(false)
  }
  return (
    <Modal title="Replay what an AI did" width={980} onClose={onClose} footer={
      <>
        <button disabled={!steps || at === 0} onClick={() => go(at - 1)}>Previous</button>
        <button disabled={!steps || at >= steps.length - 1} onClick={() => go(at + 1)}>Next</button>
        <span className="grow" />
        {possible.length > 0 && <button disabled={busy} onClick={() => void back()}><Icon name="undo" />{busy ? 'Undoing' : 'Undo from here on'}</button>}
        <button className="primary" onClick={onClose}>Close</button>
      </>
    }>
      {log && !sessions.length && <p className="muted">There is nothing to replay yet.</p>}
      {sessions.length > 0 && (
        <label className="field"><span>What was done by</span>
          <select value={session} onChange={(e) => setChosen(e.target.value)}>
            {sessions.map((s) => <option key={s.id} value={s.id}>{s.name}, {new Date(s.from).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}: {s.count === 1 ? 'one step' : `${s.count} steps`}{s.changed ? `, ${s.changed === 1 ? 'one change' : `${s.changed} changes`}` : ''}</option>)}
          </select>
        </label>
      )}
      {steps && (
        <div className="replay" onKeyDown={keys}>
          <ol ref={list} aria-label="Steps">
            {steps.map((s, i) => (
              <li key={s.id}><button aria-current={i === at ? 'step' : undefined} data-kind={s.decision === 'declined' || !s.ok ? 'stopped' : changes(s) ? 'change' : 'read'} onClick={() => setAt(i)}><span>{i + 1}. {DID(s)}</span><span className="muted">{clock(s.at)}</span></button></li>
            ))}
          </ol>
          {step && (
            <div className="replay-step" role="region" aria-label={`Step ${at + 1}`}>
              {step.reason && <p>Its reason: “{step.reason}”</p>}
              <Sql className="block tall" engine={profileOf(step.connectionId)?.engine} text={step.sql} />
              <p className="muted">{step.connectionName}{step.database && step.database !== step.connectionName ? `, ${step.database}` : ''}. {step.decision === 'approved' ? 'You allowed it. ' : step.decision === 'trusted' ? 'It ran without a question, as you had allowed for a while. ' : ''}It took {step.durationMs < 1000 ? `${Math.round(step.durationMs)} ms` : `${(step.durationMs / 1000).toFixed(1)} s`}{step.decision && step.decision !== 'trusted' ? ', with your answer' : ''}.</p>
              {step.error && <p className="outcome">{step.error}</p>}
              {step.changed?.map((t, i) => <section key={i} aria-label={t.name}><h3>What it changed in {t.name}</h3><Rows table={t} /></section>)}
              {step.seen && <Seen seen={step.seen} total={step.rows} />}
              {step.ok && !step.seen && !step.changed && (step.rows ?? 0) > 0 && <p className="muted small">The rows are kept only until Storelight is closed, or could not be told.</p>}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

function Seen({ seen, total }: { seen: NonNullable<AiStep['seen']>; total: number | null }): ReactElement {
  const columns = useMemo(() => seen.columns.map((name): ResultColumn => ({ name, type: '', kind: 'text' })), [seen])
  const veil = useVeil(columns, seen.rows)
  return (
    <section aria-label="What it saw">
      <h3>What it saw{total !== null && total > seen.rows.length ? `, the first ${seen.rows.length} of ${rows(total)}` : ''}</h3>
      {!seen.rows.length ? <p className="muted">No rows.</p> : (
        <div className="affects-rows"><table>
          <thead><tr>{seen.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
          <tbody>{veil.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c === null ? <i className="muted">NULL</i> : (isClipped(c) ? c.preview : c).slice(0, 80)}</td>)}</tr>)}</tbody>
        </table></div>
      )}
    </section>
  )
}
