import { useEffect, useRef, useState, type ReactElement } from 'react'
import { SERVICES, type AssistantStatus } from '../../shared/assistant'
import { compactPlan, type PlanNode } from '../../shared/plan'
import { compareRows, compareTimes, fasterIdeas, fasterQuestion, type FasterIdea, type Timing } from '../../shared/speedup'
import { isRelational, mainSchema } from '../../shared/types'
import { confirmRun, formatCount } from './actions'
import { SetUp } from './AskPanel'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { Sql } from './Sql'
import { refreshObjects, getState, useApp } from './state'

type Tried = FasterIdea & { id: string; timing?: Timing; error?: string; /** The index is there now. */ made?: boolean }
const shortTime = (ms: number): string => (ms < 10 ? `${ms.toFixed(1)} ms` : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`)

/** Asks the assistant for faster ways to run a query, and times each one instead of believing it. */
export function FasterDialog({ connection, database, sql, plan, measured, onUse, onClose }: {
  connection: string
  database: string
  sql: string
  plan: PlanNode[]
  measured: boolean
  onUse: (code: string) => void
  onClose: () => void
}): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === connection))
  const [status, setStatus] = useState<AssistantStatus | null>(null)
  const [setup, setSetup] = useState(false)
  const [phase, setPhase] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  /** Undefined before it was timed, and null when it takes too long. */
  const [before, setBefore] = useState<Timing | null>()
  const [ideas, setIdeas] = useState<Tried[] | null>(null)
  const job = useRef<string | null>(null)
  const engine = profile?.engine ?? 'mysql'
  const indexes = isRelational(engine)

  useEffect(() => { void api.assistant().then((s) => { setStatus(s); setSetup(!s.ready) }, (error) => setProblem(errorInfo(error).message)) }, [])
  const stop = (): void => {
    if (job.current) void api.stopAssistant(job.current).catch(() => {})
    job.current = null
    setPhase(null)
  }
  useEffect(() => stop, [])

  /** Does one thing at a time, and drops what comes back after it was stopped. */
  const work = async (steps: (id: string, current: () => boolean) => Promise<void>): Promise<void> => {
    if (job.current) return
    const id = crypto.randomUUID()
    job.current = id
    const current = (): boolean => job.current === id
    setProblem(null)
    try { await steps(id, current) } catch (error) { if (current()) setProblem(errorInfo(error).message) } finally { if (current()) { job.current = null; setPhase(null) } }
  }
  const change = (id: string, next: Partial<Tried>): void => setIdeas((all) => all && all.map((x) => (x.id === id ? { ...x, ...next } as Tried : x)))
  const time = async (id: string, statement: string): Promise<Timing | null> => {
    try { return await api.timeQuery(id, connection, database, statement) } catch (error) { if (errorInfo(error).code === 'TOO_SLOW') return null; throw error }
  }
  const find = (): Promise<void> => work(async (id, current) => {
    setIdeas(null)
    setPhase('Timing your query')
    const first = await time(id, sql)
    if (!current()) return
    setBefore(first)
    setPhase('Looking for faster ways')
    const answer = await api.askAssistant(connection, {
      id, database, sql, error: '', direct: true, turns: [{ role: 'user', text: fasterQuestion(indexes, first && first.ms) }],
      extra: `Its plan, ${measured ? 'measured by running it' : 'as the server estimates it'}:\n${JSON.stringify(compactPlan(plan)).slice(0, 60_000)}`,
    })
    if (!current()) return
    const found: Tried[] = fasterIdeas(answer, engine, engine === 'mysql' ? database : engine === 'sqlite' ? 'main' : mainSchema(engine, getState().connected[connection]?.schemas ?? []), indexes).map((i) => ({ ...i, id: crypto.randomUUID() }))
    if (!found.length) return setProblem(answer.trim() && !answer.includes('```') ? answer.trim().slice(0, 600) : 'The answer had nothing in it that can be tried.')
    setIdeas(found)
    for (const idea of found) {
      if (idea.kind !== 'rewrite') continue
      setPhase('Timing the new queries')
      const next: Partial<Tried> = await time(id, idea.sql).then((t) => (t ? { timing: t } : { error: 'It takes too long to be timed.' }), (error) => ({ error: errorInfo(error).message }))
      if (!current()) return
      change(idea.id, next)
    }
  })
  const apply = (idea: Tried & { kind: 'index' }, remove: boolean): Promise<void> => work(async (id, current) => {
    if (!profile) return
    const statement = remove ? idea.undo : idea.sql
    if (remove ? !(await confirmRun(statement, profile)) : !(await ask({
      title: profile.environment === 'production' ? 'Create this index on production?' : 'Create this index?', confirm: 'Create it', width: 520, danger: profile.environment === 'production',
      ...(profile.environment === 'production' ? { typeToConfirm: profile.name } : {}),
      body: <><p>This changes <strong>{profile.name}</strong> for everyone who uses it. The server reads the whole table to build it, which can take a while and hold up changes to a large table. You can remove it again here.</p><Sql className="block" engine={engine} text={statement} /></>,
    }))) return
    setPhase(remove ? 'Removing the index' : 'Creating the index')
    const { outcomes } = await api.run(connection, { tab: `faster-${id}`, database, script: statement, maxRows: 10, manualCommit: false }).finally(() => void api.closeTab(connection, `faster-${id}`).catch(() => {}))
    const failed = outcomes.find((o) => o.error)?.error
    if (failed) return setProblem(failed.message)
    void refreshObjects(connection)
    if (remove) return setIdeas((all) => all && all.map((x) => { if (x.id !== idea.id) return x; const { timing: _timing, error: _error, ...rest } = x; return { ...rest, made: false } }))
    change(idea.id, { made: true })
    if (!current()) return
    setPhase('Timing your query again')
    const after = await time(id, sql)
    if (current()) change(idea.id, after ? { timing: after } : { error: 'Your query still takes too long to be timed.' })
  })

  const service = !status || status.service === 'other' ? 'your service' : status.service === 'ollama' ? 'Ollama' : SERVICES[status.service].name
  if (setup && status) return <Modal title="Set up Ask AI" width={460} onClose={onClose}><SetUp status={status} onSaved={(s) => { setStatus(s); setSetup(!s.ready) }} /></Modal>
  return (
    <Modal title="Make it faster with AI" width={640} onClose={onClose} footer={<>
      {phase && <span className="muted board-phase" role="status"><span className="spinner" />{phase}</span>}
      <span className="grow" />
      {phase ? <button className="stop" onClick={stop}><Icon name="stop" />Stop</button> : <button className={ideas ? '' : 'primary'} disabled={!status?.ready || ideas?.some((i) => i.made)} onClick={() => void find()}><Icon name="spark" />{ideas ? 'Look again' : 'Find faster ways'}</button>}
    </>}>
      <Sql className="block faster-sql" engine={engine} text={sql} />
      {before !== undefined && <p className="faster-now">{before ? <><strong>{shortTime(before.ms)}</strong> now, for {formatCount(before.rows)}{before.truncated ? '+' : ''} {before.rows === 1 ? 'row' : 'rows'}</> : <>It takes <strong>too long</strong> to be timed</>}</p>}
      {problem && <p className="outcome" role="alert">{problem}</p>}
      {ideas ? (
        <ul className="faster" aria-label="Faster ways">
          {ideas.map((i) => {
            const speed = i.timing && compareTimes(before ? before.ms : null, i.timing.ms)
            const rows = i.timing && compareRows(before ?? null, i.timing)
            return (
              <li key={i.id} aria-label={i.title}>
                <header><strong>{i.title}</strong><span className="muted small">{i.kind === 'index' ? 'New index' : 'New query'}</span></header>
                {i.why && <p className="muted">{i.why}</p>}
                <Sql className="block" engine={engine} text={i.sql} />
                <footer>
                  {speed && <span className="speed" data-speed={rows?.good === false ? undefined : speed.speed}>{speed.text}</span>}
                  {i.timing && <span className="muted">{shortTime(i.timing.ms)}</span>}
                  {rows && (i.kind === 'rewrite' || rows.good === false) && <span className={rows.good === false ? 'bad' : 'muted'}>{rows.text}</span>}
                  {i.error && <span className="bad">{i.error}</span>}
                  <span className="grow" />
                  {i.kind === 'index' && !profile?.readOnly && <button disabled={phase !== null || (!i.made && ideas.some((x) => x.made))} onClick={() => void apply(i, i.made === true)}>{i.made ? 'Remove it again' : 'Create and time it'}</button>}
                  {!i.made && <button className={i.kind === 'rewrite' && speed?.speed === 'faster' && rows?.good ? 'primary' : ''} disabled={phase !== null} onClick={() => { onUse(i.sql); onClose() }}>Put in editor</button>}
                </footer>
              </li>
            )
          })}
        </ul>
      ) : <p className="muted small">Storelight runs your query up to three times to time it, and each rewritten one too, for 30 seconds at most. {service[0]!.toUpperCase() + service.slice(1)} gets the query, its plan and time, and the names, types, comments and indexes of the tables. The rows stay here. {indexes ? 'An index is created only when you say so.' : ''}</p>}
    </Modal>
  )
}
