import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { SERVICES, type AssistantStatus } from '../../shared/assistant'
import { cleanable, cleanQuestion, cleanSql, join, MOST_VALUES, mergesFrom, obvious, rowsOf, SENT_VALUES, valuesFrom, valuesSql, type Merge, type Value } from '../../shared/clean'
import { personalColumns } from '../../shared/personal'
import type { BrowseRequest, Engine, TableDetail } from '../../shared/types'
import { formatCount } from './actions'
import { SetUp } from './AskPanel'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { useApp } from './state'

type Row = Merge & { id: string; chosen: boolean }
const rowsFrom = (merges: Merge[]): Row[] => merges.map((m) => ({ ...m, id: crypto.randomUUID(), chosen: true }))
/** Spaces at the ends are what is often wrong, so they are shown. */
const seen = (text: string): string => text.replace(/^\s+|\s+$/gu, (s) => '␣'.repeat(s.length)) || '␣'

/** Brings the different spellings of a value together. Obvious ones are found here, and AI finds the rest. */
export function CleanDialog({ first, connection, database, engine, detail, request, onRehearse, onClose }: {
  first: string
  connection: string
  database: string
  engine: Engine
  detail: TableDetail
  request: Pick<BrowseRequest, 'filters' | 'rawWhere'>
  onRehearse: (sql: string) => void
  onClose: () => void
}): ReactElement {
  const columns = useMemo(() => cleanable(detail, engine), [detail, engine])
  const [column, setColumn] = useState(columns.some((c) => c.name === first) ? first : columns[0]?.name ?? '')
  const [values, setValues] = useState<Value[] | null>(null)
  const [cut, setCut] = useState(false)
  const [rows, setRows] = useState<Row[]>([])
  const [words, setWords] = useState('')
  const [phase, setPhase] = useState<string | null>('Reading the values')
  const [problem, setProblem] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [status, setStatus] = useState<AssistantStatus | null>(null)
  const [setup, setSetup] = useState(false)
  const { veil, personal } = useApp((s) => s.settings)
  const job = useRef<string | null>(null)
  const canEmpty = detail.columns.find((c) => c.name === column)?.nullable === true

  const stop = (): void => {
    if (job.current) void api.stopAssistant(job.current).catch(() => {})
    job.current = null
    setPhase(null)
  }
  useEffect(() => stop, [])
  useEffect(() => { void api.assistant().then(setStatus, () => {}) }, [])
  useEffect(() => {
    if (!column) return
    let now = true
    stop()
    setPhase('Reading the values')
    setProblem(null); setNote(null); setValues(null); setRows([])
    api.tryCard(connection, database, valuesSql(detail, column, request, engine as 'mysql')).then((set) => {
      if (!now) return
      const all = valuesFrom(set.rows)
      setCut(all.length > MOST_VALUES)
      setValues(all.slice(0, MOST_VALUES))
      setRows(rowsFrom(obvious(all.slice(0, MOST_VALUES))))
    }, (error: unknown) => { if (now) setProblem(errorInfo(error).message) }).finally(() => { if (now) setPhase(null) })
    return () => { now = false }
  }, [column])

  const kind = useMemo(() => (values ? personalColumns(detail.columns, values.map((v) => detail.columns.map((c) => (c.name === column ? v.text : null))), personal, detail.name)[detail.columns.findIndex((c) => c.name === column)] : null), [values, personal])
  const hidden = veil && Boolean(kind)
  const look = async (): Promise<void> => {
    if (!values || job.current) return
    if (!status?.ready) return setSetup(true)
    const id = crypto.randomUUID()
    job.current = id
    setProblem(null); setNote(null)
    setPhase('Looking for other spellings')
    try {
      const answer = await api.askAssistant(connection, { id, database, sql: '', error: '', extra: '', direct: true, turns: [{ role: 'user', text: cleanQuestion(column, values, words, canEmpty) }] })
      if (job.current !== id) return
      const found = mergesFrom(answer, values, canEmpty)
      if (!found) return setProblem(answer.trim() && !answer.includes('```') ? answer.trim().slice(0, 600) : 'The answer could not be read. Try again.')
      const plain = obvious(values)
      setRows(rowsFrom(join(plain, found)))
      setNote(found.length ? null : 'AI found nothing else that means the same.')
    } catch (error) {
      if (job.current === id) setProblem(errorInfo(error).message)
    } finally {
      if (job.current === id) { job.current = null; setPhase(null) }
    }
  }
  const set = (id: string, part: Partial<Row>): void => setRows((all) => all.map((r) => (r.id === id ? { ...r, ...part } : r)).filter((r) => r.from.length))
  const chosen = rows.filter((r) => r.chosen).map((r) => ({ ...r, from: r.from.filter((v) => v.text !== r.to) })).filter((r) => r.from.length)
  const count = chosen.reduce((s, r) => s + rowsOf(r), 0)
  const blank = chosen.some((r) => r.to === '')
  const service = !status || status.service === 'other' ? 'your AI service' : status.service === 'ollama' ? 'Ollama on this computer' : SERVICES[status.service].name
  if (setup && status) return <Modal title="Set up Ask AI" width={460} onClose={onClose}><SetUp status={status} onSaved={(s) => { setStatus(s); setSetup(!s.ready) }} /></Modal>
  return (
    <Modal title={`Clean up ${detail.name}`} width={640} onClose={onClose} footer={<>
      {phase && <span className="muted board-phase" role="status"><span className="spinner" />{phase}</span>}
      {!phase && blank && <span className="bad">Write what the values become.</span>}
      <span className="grow" />
      {phase && job.current ? <button className="stop" onClick={stop}><Icon name="stop" />Stop</button> : <button onClick={onClose}>Cancel</button>}
      <button className="primary" disabled={!chosen.length || phase !== null || blank || hidden} onClick={() => onRehearse(cleanSql(detail, column, chosen, request, engine as 'mysql'))}>{count ? `Rehearse ${formatCount(count)} ${count === 1 ? 'row' : 'rows'}…` : 'Rehearse…'}</button>
    </>}>
      {!columns.length ? <p className="empty">This table has no column with short texts.</p> : (
        <div className="pin-form">
          <label className="field"><span>Column</span><select value={column} disabled={phase !== null} onChange={(e) => setColumn(e.target.value)}>{columns.map((c) => <option key={c.name}>{c.name}</option>)}</select></label>
          {hidden ? <p className="outcome">This column holds personal data, which is hidden now. Show personal data first to clean it up.</p> : values && <>
            <p className="muted small">{formatCount(values.length)}{cut ? '+' : ''} different {values.length === 1 ? 'value' : 'values'}.{cut ? ` Only the ${formatCount(MOST_VALUES)} most common ones are looked at.` : ''} {rows.length ? 'These mean the same:' : 'None differ only in capitals and spaces.'}</p>
            {rows.length > 0 && <ul className="merges" aria-label="What becomes one">
              {rows.map((r) => (
                <li key={r.id}>
                  <input type="checkbox" aria-label={`Change to ${r.to ?? 'NULL'}`} checked={r.chosen} disabled={phase !== null} onChange={(e) => set(r.id, { chosen: e.target.checked })} />
                  <span className="merge-from">{r.from.map((v) => <span key={v.text} className="chip" title={`${formatCount(v.count)} ${v.count === 1 ? 'row' : 'rows'}`}>{seen(v.text)} <small className="muted">{formatCount(v.count)}</small><button className="icon-button" aria-label={`Leave ${v.text} as it is`} disabled={phase !== null} onClick={() => set(r.id, { from: r.from.filter((x) => x !== v) })}><Icon name="close" size={10} /></button></span>)}</span>
                  <span className="muted">→</span>
                  {r.to === null ? <em className="muted">NULL, no value</em> : <input aria-label="Becomes" value={r.to} disabled={phase !== null} onChange={(e) => set(r.id, { to: e.target.value })} />}
                </li>
              ))}
            </ul>}
            {note && <p className="muted">{note}</p>}
            <form className="merge-ask" onSubmit={(e) => { e.preventDefault(); void look() }}>
              <input aria-label="What AI should know" value={words} disabled={phase !== null} placeholder="Anything to know, such as: write out short names of cities" onChange={(e) => setWords(e.target.value)} />
              <button type="submit" disabled={phase !== null || !values.length}><Icon name="spark" />Find more with AI</button>
            </form>
            <p className="muted small">{kind ? <strong>This column looks like personal data. </strong> : null}AI also finds typing mistakes, short forms and old names. For that, {service} gets {values.length > SENT_VALUES ? `the ${SENT_VALUES} most common` : 'the'} values of this column and how often each comes up. A rehearsal shows every row before and after, and takes it all back. Then you decide.</p>
          </>}
          {problem && <p className="outcome" role="alert">{problem}</p>}
        </div>
      )}
    </Modal>
  )
}
