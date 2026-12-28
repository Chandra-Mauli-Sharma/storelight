import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { DebugEnd, DebugRoutine, DebugStep, DebugStop, DebugVariable } from '../../shared/debug'
import { callScript } from '../../shared/routines'
import { isClipped, type DbErrorInfo } from '../../shared/types'
import { confirmRun, connect, formatCount } from './actions'
import { Icon } from './icons'
import { withParams } from './params'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { newQuery, toast, useApp, type DebugTab as Tab } from './state'

/** Goes through a function or procedure of PostgreSQL one line at a time. */
export function DebugTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [routine, setRoutine] = useState<DebugRoutine | null>(null)
  const [call, setCall] = useState('')
  const [keep, setKeep] = useState(false)
  const [lines, setLines] = useState<number[]>([])
  const [state, setRun] = useState<'off' | 'running' | 'waiting'>('off')
  const [at, setAt] = useState<DebugStop | null>(null)
  const [end, setEnd] = useState<DebugEnd | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set())
  const turn = useRef(0)
  const here = useRef<HTMLDivElement>(null)

  const load = async (): Promise<void> => {
    setError(null)
    if (!(await connect(tab.connectionId))) return
    try {
      const found = await api.debugOpen(tab.connectionId, tab.database, tab.schema, tab.object)
      setRoutine(found)
      setCall((c) => c || (found.trigger ? '' : callScript('postgres', tab.schema, tab.object)))
    } catch (e) { setError(errorInfo(e)) }
  }
  useEffect(() => { void load() }, [])
  useEffect(() => () => { void api.debugEnd(tab.id).catch(() => {}) }, [tab.id])

  const frame = at?.frames[at.frame]
  const source = at ? at.source : (routine?.source ?? '')
  const line = frame?.line ?? 0
  const marks = at ? at.lines : lines
  useEffect(() => { here.current?.scrollIntoView({ block: 'nearest' }) }, [line, source])

  const show = (next: DebugStop): void => {
    const key = (s: DebugStop, v: DebugVariable): string => `${s.frames[s.frame]!.name}/${v.name}/${v.line}`
    const before = new Map(at?.variables.map((v) => [key(at, v), v.value]))
    setChanged(new Set(next.variables.filter((v) => before.has(key(next, v)) && before.get(key(next, v)) !== v.value).map((v) => `${v.name}/${v.line}`)))
    // Marks of the function itself are kept for the next start.
    if (next.frames[next.frame]!.oid === routine?.oid) setLines(next.lines)
    setAt(next)
  }
  /** Runs up to the next line, and shows where that is. */
  const go = async (work: () => ReturnType<typeof api.debugStep>): Promise<void> => {
    const mine = ++turn.current
    setRun('running')
    try {
      const answer = await work()
      if (mine !== turn.current) return
      if (answer.at) { show(answer.at); setRun('waiting') } else { setEnd(answer.end); setAt(null); setRun('off') }
    } catch (e) {
      if (mine !== turn.current) return
      setError(errorInfo(e))
      setAt(null)
      setRun('off')
      void api.debugEnd(tab.id).catch(() => {})
    }
  }
  const start = async (): Promise<void> => {
    if (!profile || !routine) return
    if (!call.trim()) return toast('Write the statement that runs it first.')
    const sql = await withParams(call, 'postgres')
    if (sql === null || !(await connect(profile.id)) || !(await confirmRun(sql, profile))) return
    setError(null)
    setEnd(null)
    setChanged(new Set())
    await go(() => api.debugStart(profile.id, tab.id, tab.database, { oid: routine.oid, call: sql, keep, lines }))
  }
  const step = (how: DebugStep): void => { if (state === 'waiting') void go(() => api.debugStep(tab.id, how)) }
  const stop = async (): Promise<void> => {
    turn.current++
    await api.debugEnd(tab.id).catch(() => {})
    setAt(null)
    setRun('off')
  }
  const tell = async (work: () => Promise<DebugStop>): Promise<void> => { try { show(await work()) } catch (e) { toast(errorInfo(e).message, 'bad') } }
  const mark = async (n: number): Promise<void> => {
    if (state === 'running') return
    const on = !marks.includes(n)
    if (!at || !frame) return setLines(on ? [...lines, n] : lines.filter((l) => l !== n))
    try {
      await api.debugMark(tab.id, frame.oid, n, on)
      const next = on ? [...at.lines, n] : at.lines.filter((l) => l !== n)
      setAt({ ...at, lines: next })
      if (frame.oid === routine?.oid) setLines(next)
    } catch (e) { toast(errorInfo(e).message, 'bad') }
  }
  const keys = useRef((_: KeyboardEvent): void => {})
  keys.current = (e) => {
    const how = ({ F8: 'continue', F10: 'over', F11: 'into' } as const)[e.key as 'F8']
    if (!how || state !== 'waiting') return
    e.preventDefault()
    step(how)
  }
  useEffect(() => {
    if (!active) return
    const press = (e: KeyboardEvent): void => keys.current(e)
    window.addEventListener('keydown', press)
    return () => window.removeEventListener('keydown', press)
  }, [active])

  const off = state === 'off'
  const waiting = state === 'waiting'
  const notices = at?.notices ?? end?.notices ?? []
  const rows = source.split('\n')
  return (
    <div className="tab-body">
      <div className="toolbar">
        {off ? <button className="primary" disabled={!routine || !!routine.problem} onClick={() => void start()}><Icon name="play" size={13} />Start</button> : <button onClick={() => void stop()}><Icon name="stop" size={13} />Stop</button>}
        <button className="quiet" disabled={!waiting} title="Run this line, and wait at the next one (F10)" onClick={() => step('over')}>Next line</button>
        <button className="quiet" disabled={!waiting} title="Go into the function that this line calls (F11)" onClick={() => step('into')}>Step into</button>
        <button className="quiet" disabled={!waiting} title="Run to the next marked line, or to the end (F8)" onClick={() => step('continue')}>Go on</button>
        <span className="muted" role="status">{state === 'running' ? <><span className="spinner" /> Running</> : waiting && frame ? `Waiting at line ${line}` : ''}</span>
        <span className="grow" />
        <label className="check" title="Otherwise everything it did is taken back at the end"><input type="checkbox" checked={keep} disabled={!off || !!profile?.readOnly} onChange={(e) => setKeep(e.target.checked)} />Keep what it changes</label>
      </div>
      {error && <ErrorPanel error={error} />}
      {routine?.problem && (
        <div className="empty">
          <p>{routine.problem.why}</p>
          {routine.problem.sql && <p className="choices"><button onClick={() => newQuery({ title: 'Add the debugger', connectionId: tab.connectionId, database: tab.database, sql: routine.problem!.sql })}>Write the statement that adds it</button><button onClick={() => void load()}>Check again</button></p>}
        </div>
      )}
      {routine && !routine.problem && (
        <>
          <label className="debug-call">
            <span className="muted">{routine.trigger ? 'A trigger runs this function. Write a statement that sets the trigger off.' : 'The statement that runs it'}</span>
            <textarea className="mono" rows={2} spellCheck={false} value={call} disabled={!off} placeholder={routine.trigger ? 'INSERT INTO some_table …' : ''} onChange={(e) => setCall(e.target.value)} />
          </label>
          <div className="debug">
            <div className="debug-source" role="list" aria-label="Code">
              {rows.map((text, i) => {
                const n = i + 1
                // Most code starts on the line after its opening quotes.
                if (n === 1 && !text.trim() && rows.length > 1) return null
                const marked = marks.includes(n)
                return (
                  <div key={n} role="listitem" ref={n === line ? here : null} data-here={n === line || undefined} aria-current={n === line ? 'step' : undefined}>
                    <button aria-label={`Stop at line ${n}`} aria-pressed={marked} title={marked ? 'Do not stop here' : 'Stop here'} disabled={state === 'running'} onClick={() => void mark(n)}><i />{n}</button>
                    <Sql engine="postgres" text={text || ' '} className="debug-line" />
                  </div>
                )
              })}
            </div>
            <div className="debug-side">
              {at && at.frames.length > 1 && (
                <section aria-label="Calls">
                  <h3>Calls</h3>
                  {at.frames.map((f, i) => <button key={i} className="quiet" aria-pressed={i === at.frame} disabled={!waiting} title={f.args} onClick={() => void tell(() => api.debugLook(tab.id, i))}>{f.name}<span className="muted">line {f.line}</span></button>)}
                </section>
              )}
              {at && (
                <section aria-label="Values">
                  <h3>Values</h3>
                  {at.variables.length ? (
                    <table>
                      <tbody>
                        {at.variables.map((v) => <Value key={`${frame!.oid}/${at.frame}/${v.name}/${v.line}`} variable={v} changed={changed.has(`${v.name}/${v.line}`)} busy={!waiting} onChange={(value) => void tell(() => api.debugChange(tab.id, v.name, v.line, value))} />)}
                      </tbody>
                    </table>
                  ) : <p className="muted">This function has no values of its own.</p>}
                </section>
              )}
              {end && <Ended end={end} />}
              {notices.length > 0 && <section aria-label="Messages"><h3>Messages</h3>{notices.map((n, i) => <p key={i} className="mono">{n}</p>)}</section>}
              {off && !end && !error && <p className="muted">Click a line number to stop there. While the function waits at a line, it holds its locks, so other people may have to wait for it.</p>}
            </div>
          </div>
        </>
      )}
      {!routine && !error && <div className="empty"><span className="spinner" /></div>}
    </div>
  )
}

function Value({ variable: v, changed, busy, onChange }: { variable: DebugVariable; changed: boolean; busy: boolean; onChange: (value: string) => void }): ReactElement {
  const [text, setText] = useState<string | null>(null)
  const start = (): void => setText(v.value === 'NULL' || /^-?\d+(?:\.\d+)?$/.test(v.value) ? v.value : `'${v.value.replaceAll("'", "''")}'`)
  return (
    <tr data-changed={changed || undefined}>
      <th scope="row" title={v.argument ? 'Given to the function' : `Declared on line ${v.line}`}>{v.name}<span className="muted">{v.type}</span></th>
      <td className="mono">
        {text === null ? <button className="link" disabled={busy || v.constant} title={v.constant ? 'A constant' : 'Give it another value'} onClick={start}>{v.value === '' ? <span className="muted">Empty</span> : v.value.slice(0, 2000)}</button> : (
          <input autoFocus aria-label={`New value of ${v.name}`} title="A value or an expression, such as 'paid' or 2 * 3" value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} onBlur={() => setText(null)}
            onKeyDown={(e) => { if (e.key === 'Enter') { setText(null); onChange(text) } else if (e.key === 'Escape') setText(null) }} />
        )}
      </td>
    </tr>
  )
}

function Ended({ end }: { end: DebugEnd }): ReactElement {
  const { result, error } = end
  return (
    <section aria-label="Result">
      <h3>{error ? 'It ended with an error' : 'It ended'}</h3>
      {!end.reached && <p>The statement never ran this function.</p>}
      {error && <p className="bad">{error.message}</p>}
      {error?.detail && <p>{error.detail}</p>}
      <p className="muted">{end.kept ? 'What it changed is saved.' : 'What it changed is taken back.'}</p>
      {result && result.columns.length > 0 && (
        <div className="debug-result">
          <table>
            <thead><tr>{result.columns.map((c, i) => <th key={i}>{c.name}</th>)}</tr></thead>
            <tbody>{result.rows.slice(0, 50).map((row, i) => <tr key={i}>{row.map((c, j) => <td key={j} className="mono">{c === null ? <span className="muted">NULL</span> : isClipped(c) ? c.preview : c}</td>)}</tr>)}</tbody>
          </table>
          {(result.rows.length > 50 || result.truncated) && <p className="muted">Only the first {formatCount(Math.min(50, result.rows.length))} rows are shown.</p>}
        </div>
      )}
      {result && !result.columns.length && result.affected !== null && <p>{formatCount(result.affected)} {result.affected === 1 ? 'row' : 'rows'} changed</p>}
    </section>
  )
}
