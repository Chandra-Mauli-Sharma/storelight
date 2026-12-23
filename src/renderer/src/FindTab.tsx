import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react'
import type { Found } from '../../shared/types'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, loadObjects, openTable, setStatus, useApp, type FindTab as Tab } from './state'

interface Hit extends Found { table: string }
interface Progress { done: number; total: number; table: string }
const SIZES = [['100000', '100,000 rows'], ['1000000', '1 million rows'], ['10000000', '10 million rows'], ['', 'any size']] as const

/** Looks for a value in every table of a schema. */
export function FindTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const [text, setText] = useState('')
  const [exact, setExact] = useState(false)
  const [largest, setLargest] = useState('1000000')
  const [hits, setHits] = useState<Hit[]>([])
  const [failed, setFailed] = useState<{ table: string; message: string }[]>([])
  const [skipped, setSkipped] = useState<string[]>([])
  const [progress, setProgress] = useState<Progress | null>(null)
  /** What the hits belong to, which stays when the text in the field changes. */
  const [searched, setSearched] = useState<{ text: string; exact: boolean; tables: number; stopped: boolean } | null>(null)
  const search = useRef<{ stopped: boolean } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const production = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId)?.environment === 'production')
  useEffect(() => { input.current?.focus() }, [])
  useEffect(() => () => { if (search.current) search.current.stopped = true }, [])

  const start = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!text || search.current) return
    const mine = (search.current = { stopped: false })
    const request = { text, exact }
    setHits([])
    setFailed([])
    setSearched(null)
    setStatus(tab.id, { running: true })
    const tables = ((await attempt(() => loadObjects(tab.connectionId, tab.database, tab.schema))) ?? []).filter((o) => o.kind === 'table')
    const large = tables.filter((t) => largest !== '' && (t.rowEstimate ?? 0) > Number(largest))
    setSkipped(large.map((t) => t.name))
    // Small tables first, so that the first results come soon.
    const list = tables.filter((t) => !large.includes(t)).sort((a, b) => (a.rowEstimate ?? 0) - (b.rowEstimate ?? 0))
    let done = 0
    for (const { name } of list) {
      if (mine.stopped) break
      setProgress({ done, total: list.length, table: name })
      try {
        const found = await api.find(tab.connectionId, tab.id, catalogDatabase(tab.connectionId, tab.database), tab.schema, name, request)
        if (found.length) setHits((h) => [...h, ...found.map((f) => ({ ...f, table: name }))])
        done++
      } catch (error) {
        const info = errorInfo(error)
        if (mine.stopped) break
        setFailed((f) => [...f, { table: name, message: info.message }])
        if (info.code === 'NOT_CONNECTED' || info.code === 'CLOSED') break
      }
    }
    setSearched({ ...request, tables: done, stopped: mine.stopped })
    setProgress(null)
    setStatus(tab.id, { running: false })
    search.current = null
  }
  const stop = (): void => {
    if (!search.current) return
    search.current.stopped = true
    void attempt(() => api.cancel(tab.connectionId, tab.id))
  }
  useCommands({ cancel: stop }, active)

  const used = searched ?? { text, exact }
  const counted = (n: number, word: string): string => `${formatCount(n)} ${word}${n === 1 ? '' : 's'}`
  return (
    <div className="tab-body">
      <form className="find-form" onSubmit={(e) => void start(e)}>
        <input ref={input} aria-label="Value to find" placeholder="An email, an order number, a name" value={text} disabled={progress !== null} onChange={(e) => setText(e.target.value)} />
        <label className="check"><input type="checkbox" checked={exact} disabled={progress !== null} onChange={(e) => setExact(e.target.checked)} />Whole value only</label>
        <label className="chart-pick"><span className="muted">Tables up to</span>
          <select value={largest} disabled={progress !== null} onChange={(e) => setLargest(e.target.value)}>{SIZES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select>
        </label>
        {progress ? <button type="button" className="stop" onClick={stop}>Stop</button> : <button className="primary" disabled={!text}>Find</button>}
        {progress && <span className="muted" role="status">{formatCount(progress.done)} of {counted(progress.total, 'table')}, now {progress.table}</span>}
      </form>
      {!hits.length && !searched && !progress && (
        <p className="empty">Looks in every column of every table in {tab.schema}. {production ? 'This is production, and most columns have to be read in full, so it can slow the server down.' : 'Most columns have to be read in full, so large tables take a while.'}</p>
      )}
      {searched && !hits.length && <p className="empty">{searched.stopped ? 'Stopped before anything was found.' : `Not found in ${counted(searched.tables, 'table')}.`}</p>}
      <div className="found">
        {hits.map((h) => (
          <button key={`${h.table}/${h.column}`} title={`Open the matching rows of ${h.table}`} onClick={() => openTable(tab.connectionId, tab.database, tab.schema, h.table, [{ column: h.column, op: used.exact ? '=' : 'contains', value: used.text }])}>
            <span><strong>{h.table}</strong> {h.column}</span>
            <span className="muted">{formatCount(h.rows)}{h.more ? '+' : ''} {h.rows === 1 && !h.more ? 'row' : 'rows'}</span>
            <span className="samples">{h.samples.map((s, i) => <span key={i}>{i > 0 && ', '}<Marked value={s} text={used.text} /></span>)}</span>
          </button>
        ))}
      </div>
      {(searched || skipped.length > 0 || failed.length > 0) && (
        <footer className="statusbar">
          {searched && <span>{searched.stopped ? 'Stopped after ' : 'Searched '}{counted(searched.tables, 'table')}</span>}
          {skipped.length > 0 && <span className="warn" title={skipped.join('\n')}>{counted(skipped.length, 'larger table')} left out</span>}
          {failed.length > 0 && <span className="bad" title={failed.map((f) => `${f.table}: ${f.message}`).join('\n')}>{counted(failed.length, 'table')} could not be read</span>}
        </footer>
      )}
    </div>
  )
}

function Marked({ value, text }: { value: string; text: string }): ReactElement {
  const at = value.toLowerCase().indexOf(text.toLowerCase())
  if (at < 0) return <>{value}</>
  return <>{value.slice(0, at)}<mark>{value.slice(at, at + text.length)}</mark>{value.slice(at + text.length)}</>
}
