import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react'
import { SERVICES, type AssistantStatus } from '../../shared/assistant'
import { indexesSql, indexSql, MEASURES, measureOf, nearSql, onlyMeasure, vectorColumns, vectorProblem, type Embedder, type Measure, type Near, type VectorEngine } from '../../shared/nearest'
import type { BrowseRequest, DbErrorInfo, ProfileSummary, ResultSet, TableDetail } from '../../shared/types'
import { cellText, formatDuration } from './actions'
import { Modal } from './dialogs'
import { Grid, type CellRef } from './Grid'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { newQuery } from './state'
import { useVeil } from './veil'

const NO_COLUMNS: ResultSet['columns'] = []
const NO_ROWS: ResultSet['rows'] = []
/** Finds rows by what they mean: near to a text that a model turns into numbers, or near to another row. */
export function NearDialog({ profile, database, detail, request, row, onClose }: { profile: ProfileSummary; database: string; detail: TableDetail; request: BrowseRequest; row?: Record<string, string>; onClose: () => void }): ReactElement {
  const engine = profile.engine as VectorEngine
  const columns = vectorColumns(detail.columns, engine)
  const [name, setName] = useState(columns[0]!.name)
  const column = columns.find((c) => c.name === name)!
  const only = onlyMeasure(detail, column, engine)
  const place = `near-${profile.id}-${detail.schema}.${detail.name}.${name}`
  const [status, setStatus] = useState<AssistantStatus | null>(null)
  const [from, setFrom] = useState<Embedder['from']>('ollama')
  const [model, setModel] = useState('')
  const [models, setModels] = useState<string[] | null>(null)
  const [trouble, setTrouble] = useState('')
  const [text, setText] = useState('')
  const [measure, setMeasure] = useState<Measure>('cosine')
  const [limit, setLimit] = useState(20)
  const [indexes, setIndexes] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [found, setFound] = useState<{ set: ResultSet; ms: number; sql: string } | null>(null)
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const slot = useRef(`near-${crypto.randomUUID()}`)
  const veil = useVeil(found?.set.columns ?? NO_COLUMNS, found?.set.rows ?? NO_ROWS, detail.name)
  const filtered = request.filters.length > 0 || request.rawWhere.trim() !== ''

  const run = async (sql: string): Promise<{ set: ResultSet; ms: number }> => {
    const { outcomes } = await api.run(profile.id, { tab: slot.current, database, script: sql, maxRows: 500, manualCommit: false, repeated: true })
    const last = outcomes.at(-1)!
    if (last.error) throw Object.assign(new Error(last.error.message), { info: last.error })
    return { set: last.results[0]!, ms: last.results[0]!.durationMs }
  }
  const search = async (near: () => Promise<Near>, by = measure): Promise<void> => {
    setBusy(true)
    setError(null)
    setSelection(null)
    try {
      const to = await near()
      const problem = 'vector' in to ? vectorProblem(to.vector, column) : null
      if (problem) throw new Error(problem)
      const sql = nearSql(detail, column, to, by, request, limit, engine)
      setFound({ ...(await run(sql)), sql })
    } catch (e) {
      setFound(null)
      setError(e instanceof Error && 'info' in e ? e.info as DbErrorInfo : errorInfo(e))
    } finally { setBusy(false) }
  }
  const start = (e?: FormEvent): void => {
    e?.preventDefault()
    if (row) return void search(() => Promise.resolve({ row }))
    localStorage.setItem(place, JSON.stringify({ from, model }))
    void search(async () => ({ vector: await api.embed({ from, model }, text, column.size) }))
  }

  useEffect(() => () => void api.closeTab(profile.id, slot.current).catch(() => {}), [])
  // The index says how the column is meant to be compared.
  useEffect(() => {
    void (async () => {
      const all = engine === 'postgres' ? await run(indexesSql(detail)).then(({ set }) => set.rows.map((r) => cellText(r[0])), () => null) : null
      const by = only ?? measureOf(all ?? [], name) ?? 'cosine'
      setIndexes(all)
      setMeasure(by)
      if (row) await search(() => Promise.resolve({ row }), by)
    })()
  }, [name])
  useEffect(() => {
    if (row) return
    void api.assistant().then((s) => {
      setStatus(s)
      const own = s.ready && s.service !== 'claude' && s.service !== 'ollama'
      let kept: Partial<Embedder> = {}
      try { kept = JSON.parse(localStorage.getItem(place) ?? '{}') as Partial<Embedder> } catch { /* Written by another version. */ }
      setFrom(kept.from === 'assistant' && own ? 'assistant' : kept.from === 'ollama' || !own ? 'ollama' : 'assistant')
      setModel(typeof kept.model === 'string' ? kept.model : '')
    }, () => {})
  }, [name])
  useEffect(() => {
    if (row || !status) return
    let here = true
    setModels(null)
    setTrouble('')
    void api.embedders(from).then((m) => { if (here) { setModels(m); setModel((now) => now || (m.length === 1 ? m[0]! : '')) } }, (e: unknown) => { if (here) { setModels([]); setTrouble(errorInfo(e).message) } })
    return () => { here = false }
  }, [from, status])

  const own = status?.ready && status.service !== 'claude' && status.service !== 'ollama'
  const service = from === 'ollama' ? 'Ollama on this computer' : status?.service === 'openai' ? SERVICES.openai.name : 'your service'
  const make = engine === 'postgres' && indexes !== null && measureOf(indexes, name) === null && !profile.readOnly && detail.kind === 'table' ? indexSql(detail, column, measure) : null
  return (
    <Modal title={row ? `Rows of ${detail.name} that mean the same` : `Search ${detail.name} by meaning`} width={860} onClose={onClose} footer={<>
      {found && <button onClick={() => { newQuery({ title: `Near in ${detail.name}`, connectionId: profile.id, database, sql: found.sql }); onClose() }}>Open as a query</button>}
      <span className="grow" />
      <button onClick={onClose}>Close</button>
    </>}>
      <form className="pin-form near-form" onSubmit={start}>
        {!row && <label className="field"><span>What do you look for?</span><input autoFocus value={text} placeholder="Something warm for a winter trip" onChange={(e) => setText(e.target.value)} /></label>}
        <div className="near-choices">
          {columns.length > 1 && <label className="field"><span>Column</span><select value={name} disabled={busy} onChange={(e) => { setFound(null); setName(e.target.value) }}>{columns.map((c) => <option key={c.name}>{c.name}</option>)}</select></label>}
          {!row && own && <label className="field"><span>Service</span><select value={from} disabled={busy} onChange={(e) => { setModel(''); setFrom(e.target.value as Embedder['from']) }}><option value="assistant">{status!.service === 'openai' ? SERVICES.openai.name : 'The service of Ask AI'}</option><option value="ollama">Ollama, on this computer</option></select></label>}
          {!row && <label className="field"><span>Model that filled the column</span><input list="near-models" value={model} spellCheck={false} placeholder={models === null ? 'Looking for models' : 'nomic-embed-text'} onChange={(e) => setModel(e.target.value)} /><datalist id="near-models">{models?.map((m) => <option key={m} value={m} />)}</datalist></label>}
          <label className="field"><span>Compare by</span><select value={measure} disabled={busy || only !== null} title={only ? 'The collection is made for this one' : undefined} onChange={(e) => { const by = e.target.value as Measure; setMeasure(by); if (row) void search(() => Promise.resolve({ row }), by) }}>{(Object.keys(MEASURES) as Measure[]).map((m) => <option key={m} value={m}>{MEASURES[m]}</option>)}</select></label>
          <label className="field near-count"><span>Rows</span><select value={limit} disabled={busy} onChange={(e) => setLimit(Number(e.target.value))}>{[10, 20, 50, 200].map((n) => <option key={n}>{n}</option>)}</select></label>
          <button className="primary" disabled={busy || (!row && (!text.trim() || !model.trim()))}>{busy ? 'Searching' : 'Search'}</button>
        </div>
        {!row && trouble && <p className="warn small">{trouble}</p>}
        {!row && !found && <p className="muted small">The model turns your words into {column.size ?? 'as many'} numbers{column.size === null ? ' as the column has' : ''}, and the rows whose numbers are nearest come first. It has to be the model that filled {column.name}, or the order means nothing. Only the words you type go to {service}.</p>}
        {filtered && <p className="muted small">Only rows that pass the filter of the table count.</p>}
      </form>
      {error && <ErrorPanel error={error} />}
      {found && (!found.set.rows.length ? <p className="empty">{row ? 'No other row has these numbers.' : 'No row has these numbers yet.'}</p> : <>
        <div className="with-inspector near-rows"><Grid engine={engine} columns={veil.columns} rows={veil.rows} personal={veil.kinds} selection={selection} onSelect={setSelection} hidden={hidden} onHide={setHidden} /></div>
        <p className="muted small" role="status">The nearest first, in {formatDuration(found.ms)}. {measure === 'euclidean' ? 'A smaller distance is nearer.' : measure === 'cosine' ? 'A closeness of 1 is the same direction.' : 'A higher closeness is nearer.'}{make && <> Without an index each search reads the whole table. <button className="link" onClick={() => { newQuery({ title: `Index for ${name}`, connectionId: profile.id, database, sql: make }); onClose() }}>Write one</button></>}</p>
      </>)}
    </Modal>
  )
}
