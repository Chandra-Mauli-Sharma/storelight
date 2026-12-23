import { useEffect, useRef, useState, type ReactElement } from 'react'
import { SERVICES, type AssistantStatus, type AssistantTurn } from '../../shared/assistant'
import { boardQuestion, ideasFrom, mainValue, MAX_CARDS, repairQuestion, widthFor, type CardIdea, type Dashboard, type DashboardCard } from '../../shared/dashboard'
import type { ResultSet } from '../../shared/types'
import { connect, formatCount } from './actions'
import { SetUp } from './AskPanel'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { getState, toast, useApp } from './state'

interface Proposal extends CardIdea { id: string; set?: ResultSet; error?: string; chosen: boolean }

const KIND = { number: 'Number', chart: 'Chart', table: 'Table' } as const
function found(set: ResultSet, show: CardIdea['show']): string {
  if (!set.rows.length) return 'No rows'
  if (show === 'number') return mainValue(set.columns, set.rows)?.text ?? 'Empty'
  return `${formatCount(set.rows.length)}${set.truncated ? '+' : ''} ${set.rows.length === 1 ? 'row' : 'rows'}`
}

/** Has the assistant write cards for a dashboard, tries each query, and adds the ones that the person keeps. */
export function BoardWriter({ board, onAdd, onClose }: { board: Dashboard; onAdd: (cards: DashboardCard[]) => Promise<unknown>; onClose: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const connected = useApp((s) => s.connected)
  const [status, setStatus] = useState<AssistantStatus | null>(null)
  const [setup, setSetup] = useState(false)
  const [connection, setConnection] = useState(() => {
    const used = board.cards.map((c) => c.connectionId).find((id) => profiles.some((p) => p.id === id))
    return used ?? (profiles.find((p) => connected[p.id]) ?? profiles[0])?.id ?? ''
  })
  const [database, setDatabase] = useState(() => board.cards.find((c) => c.connectionId === connection)?.database ?? '')
  const [words, setWords] = useState('')
  const [phase, setPhase] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [proposals, setProposals] = useState<Proposal[] | null>(null)
  const request = useRef<string | null>(null)
  const info = connected[connection]
  const place = database || info?.database || ''

  useEffect(() => { void api.assistant().then((s) => { setStatus(s); setSetup(!s.ready) }, (error) => setProblem(errorInfo(error).message)) }, [])
  const stop = (): void => {
    if (request.current) void api.stopAssistant(request.current).catch(() => {})
    request.current = null
    setPhase(null)
  }
  useEffect(() => stop, [])

  const write = async (): Promise<void> => {
    if (!words.trim() || phase) return
    const id = crypto.randomUUID()
    const current = (): boolean => request.current === id
    request.current = id
    setProblem(null)
    setProposals(null)
    setPhase('Connecting')
    try {
      if (!(await connect(connection))) return
      if (!current()) return
      const at = database || getState().connected[connection]?.database || ''
      const askFor = (turns: AssistantTurn[]): Promise<string> => api.askAssistant(connection, { id, database: at, turns, sql: '', error: '', extra: '', direct: true })
      const test = async (idea: CardIdea): Promise<Proposal> => {
        const base = { ...idea, id: crypto.randomUUID() }
        try { return { ...base, set: await api.tryCard(connection, at, idea.sql), chosen: true } } catch (error) { return { ...base, error: errorInfo(error).message, chosen: false } }
      }
      const testAll = async (ideas: CardIdea[], done: (all: Proposal[]) => void): Promise<Proposal[]> => {
        const all: Proposal[] = []
        for (const idea of ideas) {
          if (!current()) break
          all.push(await test(idea))
          if (current()) done([...all])
        }
        return all
      }
      setPhase('Writing the cards')
      const first: AssistantTurn = { role: 'user', text: boardQuestion(words.trim(), board.cards.map((c) => c.title)) }
      const answer = await askFor([first])
      if (!current()) return
      const ideas = ideasFrom(answer)
      if (!ideas.length) { setProblem(answer.trim() && !answer.includes('```') ? answer.trim().slice(0, 600) : 'The answer had no cards in it. Try again, or say more about what you want to see.'); return }
      setPhase('Trying the queries')
      const all = await testAll(ideas, setProposals)
      const failed = all.filter((p) => p.error)
      if (!failed.length || !current()) return
      // One more chance for the queries that the server refused.
      setPhase(failed.length === 1 ? 'Correcting a query' : `Correcting ${failed.length} queries`)
      const better = ideasFrom(await askFor([first, { role: 'assistant', text: answer }, { role: 'user', text: repairQuestion(failed.map((f) => ({ title: f.title, error: f.error! }))) }])).slice(0, failed.length)
      if (!current()) return
      await testAll(better, (fixed) => setProposals(all.map((p) => {
        const n = failed.indexOf(p)
        return n >= 0 && fixed[n] ? { ...fixed[n], title: p.title } : p
      })))
    } catch (error) {
      if (current()) setProblem(errorInfo(error).message)
    } finally {
      if (current()) { request.current = null; setPhase(null) }
    }
  }
  const chosen = proposals?.filter((p) => p.chosen && p.set) ?? []
  const add = async (): Promise<void> => {
    if (board.cards.length + chosen.length > MAX_CARDS) return toast(`A dashboard holds up to ${MAX_CARDS} cards.`, 'bad')
    await onAdd(chosen.map(({ title, show, sql }) => ({ id: crypto.randomUUID(), title, show, sql, connectionId: connection, database: place, width: widthFor(show) })))
    onClose()
  }
  const service = !status || status.service === 'other' ? 'your service' : status.service === 'ollama' ? 'Ollama' : SERVICES[status.service].name
  if (setup && status) return <Modal title="Set up Ask AI" width={460} onClose={onClose}><SetUp status={status} onSaved={(s) => { setStatus(s); setSetup(!s.ready) }} /></Modal>
  return (
    <Modal title="Write cards with AI" width={600} onClose={onClose} footer={<>
      {phase && <span className="muted board-phase" role="status"><span className="spinner" />{phase}</span>}
      <span className="grow" />
      {phase ? <button className="stop" onClick={stop}><Icon name="stop" />Stop</button> : proposals ? (<>
        <button onClick={() => void write()}>Write again</button>
        <button className="primary" disabled={!chosen.length} onClick={() => void add()}>{chosen.length === 1 ? 'Add 1 card' : `Add ${chosen.length} cards`}</button>
      </>) : <button className="primary" disabled={!words.trim() || !connection || !status?.ready} onClick={() => void write()}><Icon name="spark" />Write cards</button>}
    </>}>
      <form className="pin-form" onSubmit={(e) => { e.preventDefault(); void write() }}>
        <label className="field"><span>What do you want to see?</span>
          <textarea autoFocus rows={3} value={words} disabled={phase !== null} placeholder="Sales and orders this month, how they changed over the year, and what sells best" onChange={(e) => setWords(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void write() } }} />
        </label>
        <div className="board-place">
          <label className="field"><span>Connection</span><select value={connection} disabled={phase !== null} onChange={(e) => { setConnection(e.target.value); setDatabase(''); setProposals(null) }}>{profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          {info && info.databases.length > 0 && <label className="field"><span>Database</span><select value={place} disabled={phase !== null} onChange={(e) => { setDatabase(e.target.value); setProposals(null) }}>{!place && <option value="">Choose one</option>}{info.databases.map((d) => <option key={d}>{d}</option>)}</select></label>}
        </div>
      </form>
      {problem && <p className="outcome" role="alert">{problem}</p>}
      {proposals ? (
        <ul className="proposals" aria-label="Cards">
          {proposals.map((p) => (
            <li key={p.id} data-bad={p.error ? '' : undefined}>
              <label className="check"><input type="checkbox" checked={p.chosen} disabled={!p.set || phase !== null} onChange={(e) => setProposals(proposals.map((x) => (x.id === p.id ? { ...x, chosen: e.target.checked } : x)))} /><strong>{p.title}</strong></label>
              <span className="muted">{KIND[p.show]}</span>
              <span className="proposal-value" title={p.set ? found(p.set, p.show) : undefined}>{p.set ? found(p.set, p.show) : 'Does not work'}</span>
              {p.error && <p className="bad small">{p.error}</p>}
              <details><summary>Query</summary><Sql className="block" engine={profiles.find((x) => x.id === connection)?.engine} text={p.sql} /></details>
            </li>
          ))}
        </ul>
      ) : <p className="muted small">{service[0]!.toUpperCase() + service.slice(1)} gets your request with the names, types and comments of tables and columns, the titles of cards that are here, and the error message when a query fails. Storelight runs each query to check it, only if it reads, and the rows stay here.</p>}
    </Modal>
  )
}
