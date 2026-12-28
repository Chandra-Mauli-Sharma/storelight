import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { readAnswer, SERVICES, type AssistantStatus } from '../../shared/assistant'
import type { ResultSet } from '../../shared/types'
import { amount, breakdownsFrom, byTelling, changeQuestion, conclusion, measures, MOST_PARTS, percent, pointsOf, signed, sumOf, weigh, wordsQuestion, type Change, type Weighed } from '../../shared/whyChange'
import { connect } from './actions'
import { SetUp } from './AskPanel'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { useApp } from './state'
import { coveredSet } from './veil'

export interface Changed { connection: string; database: string; sql: string; set: ResultSet; title?: string }
type Found = { by: string; sql: string } & ({ weighed: Weighed } | { problem: string })

/** Finds the parts of the data that made a number change. The assistant writes the queries, and the app does the sums. */
export function WhyChange({ about, onClose }: { about: Changed; onClose: () => void }): ReactElement {
  const { set } = about
  const engine = useApp((s) => s.profiles.find((p) => p.id === about.connection)?.engine) ?? 'mysql'
  const numbers = useMemo(() => measures(set.columns).filter((i) => pointsOf(set.columns, set.rows, i)), [set])
  const [measure, setMeasure] = useState(numbers[0])
  const points = useMemo(() => pointsOf(set.columns, set.rows, measure), [set, measure])
  // Sorted from the newest to the oldest, the first two rows are the last two points.
  const down = points ? points.list[0]!.label > points.list.at(-1)!.label : false
  const [from, setFrom] = useState(points ? (down ? 1 : points.list.length - 2) : 0)
  const [to, setTo] = useState(points ? (down ? 0 : points.list.length - 1) : 0)
  const [words, setWords] = useState({ before: 'the month before', after: 'this month' })
  const [status, setStatus] = useState<AssistantStatus | null>(null)
  const [setup, setSetup] = useState(false)
  const [phase, setPhase] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [found, setFound] = useState<Found[] | null>(null)
  const [said, setSaid] = useState<string | null>(null)
  const job = useRef<string | null>(null)

  useEffect(() => { void api.assistant().then((s) => { setStatus(s); setSetup(!s.ready) }, (error) => setProblem(errorInfo(error).message)) }, [])
  const stop = (): void => {
    if (job.current) void api.stopAssistant(job.current).catch(() => {})
    job.current = null
    setPhase(null)
  }
  useEffect(() => stop, [])
  const again = (): void => { setFound(null); setSaid(null); setProblem(null) }

  const known: Change | null = points ? { before: points.list[from]!.value, after: points.list[to]!.value } : null
  const name = set.columns[points?.value ?? measures(set.columns)[0] ?? 0]?.name ?? 'the number'
  const labels = points ? { before: points.list[from]!.label, after: points.list[to]!.label } : words
  const good = (found ?? []).flatMap((f) => ('weighed' in f ? [f.weighed] : [])).sort(byTelling)
  const change = known ?? (good[0] ? sumOf(good[0].parts) : null)

  const work = async (steps: (id: string, current: () => boolean) => Promise<void>): Promise<void> => {
    if (job.current) return
    const id = crypto.randomUUID()
    job.current = id
    const current = (): boolean => job.current === id
    setProblem(null)
    try { await steps(id, current) } catch (error) { if (current()) setProblem(errorInfo(error).message) } finally { if (current()) { job.current = null; setPhase(null) } }
  }
  const explain = (): Promise<void> => work(async (id, current) => {
    again()
    if (!(await connect(about.connection)) || !current()) return
    setPhase('Finding ways to split it')
    const answer = await api.askAssistant(about.connection, {
      id, database: about.database, sql: about.sql, error: '', extra: '', direct: true,
      turns: [{ role: 'user', text: changeQuestion({ name, point: points ? set.columns[points.at]!.name : 'period', ...labels, change: known }) }],
    })
    if (!current()) return
    const ideas = breakdownsFrom(answer, engine)
    if (!ideas.length) return setProblem(answer.trim() && !answer.includes('```') ? answer.trim().slice(0, 600) : 'The answer had no queries in it that can be run. Try again.')
    const all: Found[] = []
    for (const idea of ideas) {
      setPhase(`Splitting it by ${idea.by}`)
      const one = await api.tryCard(about.connection, about.database, idea.sql).then((s): Found => {
        const weighed = weigh(idea.by, s.columns, coveredSet(s).rows, known, s.truncated)
        return typeof weighed === 'string' ? { ...idea, problem: weighed } : { ...idea, weighed }
      }, (error: unknown): Found => ({ ...idea, problem: errorInfo(error).message }))
      if (!current()) return
      all.push(one)
      setFound([...all])
    }
  })
  const say = (): Promise<void> => work(async (id, current) => {
    setPhase('Putting it in words')
    const answer = await api.askAssistant(about.connection, { id, database: about.database, sql: '', error: '', extra: '', direct: true, turns: [{ role: 'user', text: wordsQuestion(name, labels.before, labels.after, change!, good) }] })
    if (current()) setSaid(readAnswer(answer).filter((p) => p.type === 'text').map((p) => p.text).join('\n').trim() || 'There was no answer. Try again.')
  })

  const service = !status || status.service === 'other' ? 'Your service' : status.service === 'ollama' ? 'Ollama' : SERVICES[status.service].name
  if (setup && status) return <Modal title="Set up Ask AI" width={460} onClose={onClose}><SetUp status={status} onSaved={(s) => { setStatus(s); setSetup(!s.ready) }} /></Modal>
  const pick = (label: string, value: number, choose: (n: number) => void): ReactElement => (
    <label className="field"><span>{label}</span><select value={value} disabled={phase !== null} onChange={(e) => { choose(Number(e.target.value)); again() }}>{points!.list.map((p, i) => <option key={i} value={i}>{p.label} ({amount(p.value)})</option>)}</select></label>
  )
  const order = [...(found ?? [])].sort((a, b) => ('weighed' in a && 'weighed' in b ? byTelling(a.weighed, b.weighed) : Number('weighed' in b) - Number('weighed' in a)))
  return (
    <Modal title="Explain a change" width={720} onClose={onClose} footer={<>
      {phase && <span className="muted board-phase" role="status"><span className="spinner" />{phase}</span>}
      <span className="grow" />
      {phase ? <button className="stop" onClick={stop}><Icon name="stop" />Stop</button> : <>
        {good.length > 0 && change && !said && <button onClick={() => void say()}>Put it in words</button>}
        <button className="primary" disabled={!status?.ready || (points ? from === to : !words.before.trim() || !words.after.trim())} onClick={() => void explain()}><Icon name="spark" />{found ? 'Explain again' : 'Explain'}</button>
      </>}
    </>}>
      <div className="why-change">
        <div className="board-place">
          {points && numbers.length > 1 && <label className="field"><span>Number</span><select value={measure} disabled={phase !== null} onChange={(e) => { setMeasure(Number(e.target.value)); again() }}>{numbers.map((i) => <option key={i} value={i}>{set.columns[i]!.name}</option>)}</select></label>}
          {points ? <>{pick('Before', from, setFrom)}{pick('After', to, setTo)}</> : <>
            <label className="field"><span>Before</span><input value={words.before} disabled={phase !== null} onChange={(e) => { setWords({ ...words, before: e.target.value }); again() }} /></label>
            <label className="field"><span>After</span><input value={words.after} disabled={phase !== null} onChange={(e) => { setWords({ ...words, after: e.target.value }); again() }} /></label>
          </>}
        </div>
        {change && <p className="change-line"><span>{name}</span> <strong>{amount(change.before)} → {amount(change.after)}</strong> <strong data-down={change.after < change.before ? '' : undefined}>{signed(change.after - change.before)}{percent(change) && ` (${percent(change)})`}</strong></p>}
        {problem && <p className="outcome" role="alert">{problem}</p>}
        {!phase && change && good.length > 0 && <p className="change-answer" role="status">{conclusion(change, good[0]) || 'No split adds up to the two numbers, so there is no short answer. Look at the parts with care.'}</p>}
        {said && <p className="change-said">{said}</p>}
        {order.map((f) => (
          <section key={f.sql} aria-label={`By ${f.by}`}>
            <h3>By {f.by}</h3>
            {'problem' in f ? <p className="bad small">{f.problem}</p> : <Parts weighed={f.weighed} />}
            <details><summary>Query</summary><Sql className="block" engine={engine} text={f.sql} /></details>
          </section>
        ))}
        {!found && !phase && <p className="muted small">{service} gets the query, the two numbers, and the names, types and comments of tables and columns, and writes queries that split the number. Storelight runs them, only when they read, and does the sums itself. The rows stay on your computer, unless you press <em>Put it in words</em>, which sends the parts you see.</p>}
      </div>
    </Modal>
  )
}

function Parts({ weighed }: { weighed: Weighed }): ReactElement {
  const shown = weighed.parts.slice(0, MOST_PARTS)
  const rest = weighed.parts.slice(MOST_PARTS)
  const most = Math.max(...weighed.parts.map((p) => Math.abs(p.after - p.before)), 1e-9)
  const others = rest.length ? [{ name: `${rest.length} more`, ...sumOf(rest) }] : []
  return (
    <>
      {!weighed.whole && <p className="muted small">These parts do not add up to the two numbers. That is normal for an average or a count of different things, but it can also mean that the query counts something else.</p>}
      <table className="change-parts">
        <thead><tr><th>Part</th><th>Before</th><th>After</th><th>Change</th><th /></tr></thead>
        <tbody>{[...shown, ...others].map((p, i) => {
          const d = p.after - p.before
          return <tr key={i}><td title={p.name}>{p.name}</td><td>{amount(p.before)}</td><td>{amount(p.after)}</td><td>{signed(d)}</td><td className="change-bar" data-down={d < 0 ? '' : undefined}><i style={{ width: `${Math.min(100, (Math.abs(d) / most) * 100)}%` }} /></td></tr>
        })}</tbody>
      </table>
    </>
  )
}
