import { useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { alertText, chartOf, crossed, mainValue, numberOf } from '../../../shared/dashboard'
import type { ParamValue } from '../../../shared/params'
import type { PhoneCalls } from '../../../shared/phone'
import { isClipped, type ApprovalRequest, type Environment, type ResultSet } from '../../../shared/types'
import type { SlowReport } from '../../../shared/whySlow'
import { Affects } from '../Affects'
import { ChartView } from '../ChartView'
import { Icon } from '../icons'
import { Sql } from '../Sql'
import { Away, begin, call, NotPaired } from './line'

type Look = ReturnType<PhoneCalls['look']>
type Page = 'requests' | 'dashboards' | 'queries' | 'servers'
const PAGES = [['requests', 'Requests', 'bell'], ['dashboards', 'Dashboards', 'dashboards'], ['queries', 'Queries', 'saved'], ['servers', 'Servers', 'activity']] as const
const Where = ({ name, environment }: { name: string; environment: Environment }): ReactElement => <span className="where" data-env={environment}>{environment === 'production' ? 'Production ' : ''}{name}</span>
const said = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function Rows({ set }: { set: ResultSet }): ReactElement {
  if (!set.columns.length) return <p className="muted">It gave back no table.</p>
  if (!set.rows.length) return <p className="muted">No rows</p>
  return <>
    <div className="phone-rows" tabIndex={0}><table>
      <thead><tr>{set.columns.map((c, i) => <th key={i}>{c.name}</th>)}</tr></thead>
      <tbody>{set.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} data-number={set.columns[j]!.kind === 'number' ? '' : undefined}>{c === null ? <i className="muted">NULL</i> : (isClipped(c) ? c.preview : c).slice(0, 300)}</td>)}</tr>)}</tbody>
    </table></div>
    <p className="muted small">{set.rows.length} {set.rows.length === 1 ? 'row' : 'rows'}{set.truncated ? ' shown. There are more' : ''}</p>
  </>
}

function Request({ request: r, done }: { request: ApprovalRequest; done: () => void }): ReactElement {
  const [busy, setBusy] = useState(false)
  const [sure, setSure] = useState(false)
  const [problem, setProblem] = useState('')
  const answer = async (allow: boolean): Promise<void> => {
    // A tap can be a slip, so one that changes data on production asks again.
    if (allow && !sure && (r.environment === 'production' || r.dangers.length)) return setSure(true)
    setBusy(true)
    try { if (!(await call('answer', r.id, allow))) setProblem('It was answered already, or it no longer waits.'); done() } catch (e) { setProblem(said(e)); setBusy(false) }
  }
  return (
    <article className="phone-card" aria-label={`${r.client} asks`}>
      <header><strong>{r.client} wants to run this</strong><Where name={r.connectionName} environment={r.environment} /></header>
      {r.reason && <p>{r.reason}</p>}
      <Sql text={r.sql} engine={undefined} />
      {r.dangers.map((d) => <p key={d} className="phone-danger"><Icon name="warning" />{d}</p>)}
      {r.affects && <Affects affected={r.affects} />}
      {problem && <p role="alert" className="phone-danger">{problem}</p>}
      <footer><button disabled={busy} onClick={() => void answer(false)}>Refuse</button><button className={sure ? 'danger' : 'primary'} disabled={busy} onClick={() => void answer(true)}>{sure ? 'Yes, run it' : 'Allow'}</button></footer>
    </article>
  )
}

function Card({ board, card, turn }: { board: string; card: Look['dashboards'][number]['cards'][number]; turn: number }): ReactElement {
  const [set, setSet] = useState<ResultSet | null>(null)
  const [problem, setProblem] = useState('')
  useEffect(() => {
    let gone = false
    call('card', board, card.id).then((s) => { if (!gone) { setSet(s); setProblem('') } }, (e) => { if (!gone) setProblem(said(e)) })
    return () => { gone = true }
  }, [board, card.id, turn])
  const value = set && card.show === 'number' ? mainValue(set.columns, set.rows) : null
  const alarm = set && card.show === 'number' && crossed(card.alert, numberOf(set.columns, set.rows))
  return (
    <article className="phone-card" aria-label={card.title} data-alarm={alarm ? '' : undefined}>
      <header><strong>{card.title}</strong>{alarm && <span className="bad small">{alertText(card.alert!)}</span>}</header>
      {problem ? <p role="alert" className="phone-danger">{problem}</p> : !set ? <p className="muted">Loading</p>
        : card.show === 'number' ? <div className="phone-number">{value ? value.text ?? 'NULL' : 'No rows'}</div>
        : card.show === 'chart' && set.rows.length ? <div className="phone-chart"><ChartView set={set} config={chartOf(card, set.columns, set.rows)} plain onChange={() => {}} /></div> : <Rows set={set} />}
    </article>
  )
}

function Query({ query: q }: { query: Look['queries'][number] }): ReactElement {
  const [values, setValues] = useState<Record<string, string>>({})
  const [set, setSet] = useState<ResultSet | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async (): Promise<void> => {
    setBusy(true)
    setProblem('')
    try { setSet(await call('query', q.id, Object.fromEntries(q.params.map((p): [string, ParamValue] => { const text = values[p.name] ?? ''; return [p.name, { kind: !text ? 'null' : p.kind === 'number' ? 'number' : 'text', text }] })))) } catch (e) { setSet(null); setProblem(said(e)) }
    setBusy(false)
  }
  return <>
    <Sql text={q.sql} engine={undefined} />
    {q.params.map((p) => <label className="field" key={p.name}><span>{p.name}</span><input value={values[p.name] ?? ''} inputMode={p.kind === 'number' ? 'decimal' : 'text'} autoCapitalize="off" autoCorrect="off" onChange={(e) => setValues({ ...values, [p.name]: e.target.value })} /></label>)}
    <button className="primary phone-wide" disabled={busy} onClick={() => void run()}>{busy ? <span className="spinner" /> : <Icon name="play" />}Run</button>
    {problem && <p role="alert" className="phone-danger">{problem}</p>}
    {set && <Rows set={set} />}
  </>
}

function Health({ server }: { server: Look['servers'][number] }): ReactElement {
  const [report, setReport] = useState<SlowReport | null>(null)
  const [problem, setProblem] = useState('')
  const look = useCallback((): void => { setReport(null); setProblem(''); call('health', server.id).then(setReport, (e) => setProblem(said(e))) }, [server.id])
  useEffect(look, [look])
  if (problem) return <><p role="alert" className="phone-danger">{problem}</p><button className="phone-wide" onClick={look}>Try again</button></>
  if (!report) return <p className="muted"><span className="spinner" /> Watching the server for a few seconds</p>
  return <>
    <article className="phone-card" data-good={report.causes.length ? undefined : ''}>
      <strong>{report.causes.length ? `${report.causes.length} ${report.causes.length === 1 ? 'thing' : 'things'} to look at` : 'Nothing holds this server up right now'}</strong>
      <span className="muted small">It answers in {report.roundTrip < 10 ? report.roundTrip.toFixed(1) : Math.round(report.roundTrip)} ms</span>
    </article>
    {report.causes.map((c, i) => <article key={i} className="phone-card"><strong>{c.title}</strong><p>{c.detail}</p></article>)}
    {report.unseen.map((u) => <p key={u} className="muted small">{u}</p>)}
    <button className="phone-wide" onClick={look}>Look again</button>
  </>
}

export function PhoneApp(): ReactElement {
  const [look, setLook] = useState<Look | null>(null)
  const [state, setState] = useState<'starting' | 'here' | 'away' | 'unknown'>('starting')
  const [page, setPage] = useState<Page>('requests')
  const [open, setOpen] = useState<string | null>(null)
  const [turn, setTurn] = useState(0)
  const first = useRef(true)
  const refresh = useCallback(async (): Promise<void> => {
    try {
      const next = await call('look')
      setLook(next)
      setState('here')
      if (first.current && !next.requests.length && next.dashboards.length) setPage('dashboards')
      first.current = false
    } catch (e) { setState(e instanceof NotPaired ? 'unknown' : e instanceof Away ? 'away' : 'here') }
  }, [])
  useEffect(() => {
    void begin().then(refresh, (e) => setState(e instanceof NotPaired ? 'unknown' : 'away'))
    // Questions of AI tools do not wait for long, so they come up soon.
    const timer = setInterval(() => { if (!document.hidden) void refresh() }, 4000)
    const back = (): void => { if (!document.hidden) void refresh() }
    document.addEventListener('visibilitychange', back)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', back) }
  }, [])

  if (state === 'unknown') return <main className="phone-alone"><h1>Pair this phone</h1><p>On your computer, open Storelight, choose “Your Phone…” in the View menu, and scan the code with the camera of this phone.</p></main>
  if (!look) return <main className="phone-alone">{state === 'away' ? <><h1>Your computer does not answer</h1><p>Check that Storelight is open there, and that this phone is on the same Wi-Fi.</p><button onClick={() => void refresh()}>Try again</button></> : <span className="spinner" />}</main>
  const go = (to: Page): void => { setPage(to); setOpen(null) }
  const board = page === 'dashboards' ? look.dashboards.find((d) => d.id === open) : undefined
  const query = page === 'queries' ? look.queries.find((q) => q.id === open) : undefined
  const server = page === 'servers' ? look.servers.find((s) => s.id === open) : undefined
  const inside = board ?? query ?? server
  const list = <T extends { id: string; name: string }>(items: T[], none: string, about: (item: T) => ReactNode): ReactElement => items.length
    ? <ul className="phone-list-page">{items.map((i) => <li key={i.id}><button onClick={() => setOpen(i.id)}><strong>{i.name}</strong><span className="muted small">{about(i)}</span></button></li>)}</ul> : <p className="phone-none">{none}</p>
  return (
    <div className="phone">
      <header className="phone-top">
        {inside && <button className="icon-button" aria-label="Back" onClick={() => setOpen(null)}><Icon name="chevron" /></button>}
        <h1>{inside?.name ?? PAGES.find(([p]) => p === page)![1]}</h1>
        {board && <button className="icon-button" aria-label="Refresh" onClick={() => setTurn(turn + 1)}><Icon name="refresh" /></button>}
      </header>
      <main key={`${page}/${open}`}>
        {state === 'away' && <p role="alert" className="phone-away">Your computer does not answer. This is what it said last.</p>}
        {page === 'requests' && (look.requests.length ? look.requests.map((r) => <Request key={r.id} request={r} done={() => void refresh()} />) : <p className="phone-none">No AI tool waits for you. When one wants to change something, you can allow or refuse it here.</p>)}
        {page === 'dashboards' && (board ? board.cards.map((c) => <Card key={c.id} board={board.id} card={c} turn={turn} />) : list(look.dashboards, 'Make a dashboard on the computer, and it shows up here.', (d) => `${d.cards.length} ${d.cards.length === 1 ? 'card' : 'cards'}`))}
        {page === 'queries' && (query ? <Query query={query} /> : list(look.queries, 'Save a query that only reads on the computer, and you can run it here.', (q) => <Where name={q.connection} environment={q.environment} />))}
        {page === 'servers' && (server ? <Health server={server} /> : list(look.servers, 'Servers that you add on the computer show up here.', (s) => <Where name={s.engine === 'postgres' ? 'PostgreSQL' : s.engine} environment={s.environment} />))}
      </main>
      <nav aria-label="Pages">{PAGES.map(([id, name, icon]) => <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => go(id)}><Icon name={icon} size={20} />{name}{id === 'requests' && look.requests.length > 0 && <b>{look.requests.length}</b>}</button>)}</nav>
    </div>
  )
}
