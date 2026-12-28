import { useEffect, useRef, useState, type ReactElement } from 'react'
import { raceOf, winnerOf, type Timing } from '../../shared/speedup'
import { judge, splitStatements } from '../../shared/sql'
import { isSql } from '../../shared/types'
import { connect, formatCount } from './actions'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { api, errorInfo } from './request'
import { getState, useApp } from './state'

export interface Side { connection: string; database: string; sql: string }
type Runs = { timings: Timing[]; error?: string }
const NAMES = ['A', 'B'] as const
const ROUNDS = [3, 5, 10, 20, 50]
/** No new round starts after this. */
const LONGEST_MS = 60_000
const PAID = new Set(['bigquery', 'snowflake', 'databricks'])
const shortTime = (ms: number): string => (ms < 10 ? `${ms.toFixed(1)} ms` : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`)

/** Runs two queries in turns, so that a server that is busy for a moment slows down both. */
export function RaceDialog({ sides: first, onClose }: { sides: [Side, Side]; onClose: () => void }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const [sides, setSides] = useState(first)
  const paid = sides.some((s) => PAID.has(profiles.find((p) => p.id === s.connection)?.engine ?? ''))
  const [rounds, setRounds] = useState(paid ? 3 : 10)
  const [runs, setRuns] = useState<[Runs, Runs] | null>(null)
  const [round, setRound] = useState<number | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const job = useRef<string | null>(null)
  const stop = (): void => {
    if (job.current) void api.stopAssistant(job.current).catch(() => {})
    job.current = null
    setRound(null)
  }
  useEffect(() => stop, [])
  const change = (i: 0 | 1, part: Partial<Side>): void => {
    setSides((s) => (i ? [s[0], { ...s[1], ...part }] : [{ ...s[0], ...part }, s[1]]))
    setRuns(null)
    setProblem(null)
  }
  const start = async (): Promise<void> => {
    for (const [i, s] of sides.entries()) {
      const engine = profiles.find((p) => p.id === s.connection)?.engine
      const all = engine ? splitStatements(s.sql, engine) : []
      if (!engine || all.length !== 1 || judge(all[0]!.sql, engine).effect !== 'read') return setProblem(`${NAMES[i]} has to be one query that only reads.`)
    }
    for (const s of sides) if (!(await connect(s.connection))) return
    const id = crypto.randomUUID()
    job.current = id
    setProblem(null)
    const now: [Runs, Runs] = [{ timings: [] }, { timings: [] }]
    const began = performance.now()
    for (let r = 0; r < rounds && (r < 2 || performance.now() - began < LONGEST_MS); r++) {
      setRound(r + 1)
      // Each begins every other round, so that neither always runs on what the other has just read.
      for (const i of r % 2 ? [1, 0] as const : [0, 1] as const) {
        const { connection, database, sql } = sides[i]
        const got = await api.timeQuery(id, connection, database, sql, true).then((t) => ({ t }), (e: unknown) => ({ error: errorInfo(e).message }))
        if (job.current !== id) return
        if ('error' in got) now[i].error = got.error
        else now[i].timings.push(got.t)
        setRuns([{ ...now[0] }, { ...now[1] }])
        if (now[i].error) { job.current = null; return setRound(null) }
      }
    }
    job.current = null
    setRound(null)
  }
  const races = runs?.map((r) => raceOf(r.timings.map((t) => t.ms)))
  const result = round === null && races?.[0] && races[1] && !runs!.some((r) => r.error) ? winnerOf(races[0], races[1]) : null
  const [a, b] = [runs?.[0].timings[0], runs?.[1].timings[0]]
  const sameRows = a && b ? (a.truncated || b.truncated ? null : a.rows === b.rows && a.digest === b.digest) : null
  const longest = Math.max(0.1, ...(runs?.flatMap((r) => r.timings.map((t) => t.ms)) ?? []))
  return (
    <Modal title="Speed test" width={820} onClose={onClose} footer={<>
      <label className="check">Rounds <select value={rounds} disabled={round !== null} onChange={(e) => setRounds(Number(e.target.value))}>{ROUNDS.map((r) => <option key={r}>{r}</option>)}</select></label>
      {problem && <span className="bad" role="alert">{problem}</span>}
      <span className="grow" />
      {round !== null && <span className="muted" role="status"><span className="spinner" /> Round {round} of {rounds}</span>}
      {round !== null ? <button className="stop" onClick={stop}><Icon name="stop" />Stop</button> : <><button onClick={onClose}>Close</button><button className="primary" onClick={() => void start()}>{runs ? 'Run again' : 'Start'}</button></>}
    </>}>
      <div className="race">
        {result && <p className="race-result" role="status"><strong>{result.winner ? `${NAMES[result.winner === 'a' ? 0 : 1]} is ${result.text}` : result.text}</strong>{!result.sure && <span className="muted"> Some runs were the other way round, so it may be chance. More rounds tell more.</span>}
          {sameRows === false && <span className="bad"> They do not give the same rows.</span>}{sameRows && <span className="muted"> Both give the same rows.</span>}</p>}
        <div className="race-sides">
          {sides.map((s, i) => {
            const race = races?.[i]
            const run = runs?.[i]
            const info = getState().connected[s.connection]
            return (
              <section key={NAMES[i]} aria-label={NAMES[i]} data-winner={result?.winner === (i ? 'b' : 'a') ? '' : undefined}>
                <header><h3>{NAMES[i]}</h3>
                  <select aria-label={`Connection of ${NAMES[i]}`} value={s.connection} disabled={round !== null} onChange={(e) => change(i as 0 | 1, { connection: e.target.value, database: getState().connected[e.target.value]?.database ?? '' })}>{profiles.filter((p) => isSql(p.engine)).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
                  {info && info.databases.length > 1 && <select aria-label={`Database of ${NAMES[i]}`} value={s.database} disabled={round !== null} onChange={(e) => change(i as 0 | 1, { database: e.target.value })}>{!s.database && <option value="">No database</option>}{info.databases.map((d) => <option key={d}>{d}</option>)}</select>}
                </header>
                <textarea aria-label={`Query ${NAMES[i]}`} spellCheck={false} value={s.sql} disabled={round !== null} onChange={(e) => change(i as 0 | 1, { sql: e.target.value })} />
                {run?.error && <p className="bad" role="alert">{run.error}</p>}
                {race && run && <>
                  <p className="race-time"><strong>{shortTime(race.ms)}</strong> <span className="muted">{shortTime(race.low)} to {shortTime(race.high)}, {formatCount(run.timings[0]!.rows)}{run.timings[0]!.truncated ? '+' : ''} {run.timings[0]!.rows === 1 ? 'row' : 'rows'}</span></p>
                  <div className="race-bars" role="img" aria-label={`${run.timings.length} runs: ${run.timings.map((t) => shortTime(t.ms)).join(', ')}`}>{run.timings.map((t, r) => <i key={r} data-first={r === 0 && run.timings.length > 2 ? '' : undefined} title={`Run ${r + 1}: ${shortTime(t.ms)}`} style={{ height: `${Math.max(3, (t.ms / longest) * 100)}%` }} />)}</div>
                </>}
              </section>
            )
          })}
        </div>
        <p className="muted small">Both run in turns, one after the other, and only read. The first run of each does not count, because it fills the caches of the server. The time in bold is the middle one, with the way to the server and back.{paid ? ' Each run is charged like any other query.' : ''}</p>
      </div>
    </Modal>
  )
}
