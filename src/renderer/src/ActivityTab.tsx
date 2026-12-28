import { useEffect, useRef, useState, type ReactElement } from 'react'
import { chargesByQuery, countsQueries, isStateless, type DbErrorInfo, type ServerProcess } from '../../shared/types'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { Slowest } from './Slowest'
import { Costs } from './Costs'
import { WhySlow } from './WhySlow'
import { canWatchHealth } from '../../shared/health'
import { HealthView } from './HealthView'
import { inTeam } from './team'
import { useShown } from './shown'
import { api, errorInfo } from './request'
import { attempt, newQuery, profileOf, setState, toast, useApp, type ActivityTab as Tab } from './state'

type Look = NonNullable<Tab['look']>
const EVERY_MS = 3000
const STATES = { running: 'Running', transaction: 'Idle in a transaction', idle: 'Idle' }

function since(seconds: number): string {
  if (seconds < 60) return `${seconds} s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ${seconds % 60} s`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`
  return `${Math.floor(seconds / 86_400)} d ${Math.floor((seconds % 86_400) / 3600)} h`
}

/** What a server is running now, and what it spent the most time on. */
export function ActivityTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const engine = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId)?.engine)
  const show = (look: Look): void => setState((s) => ({ tabs: s.tabs.map((t) => (t.id === tab.id ? { ...tab, look } : t)) }))
  const look = tab.look ?? 'now'
  const choice = (
    <div className="segments" role="group" aria-label="Show">
      <button aria-pressed={look === 'now'} onClick={() => show('now')}>Now</button>
      {countsQueries(engine) && <button aria-pressed={look === 'slowest'} onClick={() => show('slowest')}>Slowest queries</button>}
      {!isStateless(engine) && <button aria-pressed={look === 'why'} onClick={() => show('why')}>Why is it slow?</button>}
      {!inTeam && canWatchHealth(engine) && <button aria-pressed={look === 'health'} onClick={() => show('health')}>Over time</button>}
      {chargesByQuery(engine) && <button aria-pressed={look === 'cost'} onClick={() => show('cost')}>What it cost</button>}
    </div>
  )
  if (look === 'health') return <HealthView tab={tab} active={active} choice={choice} />
  if (look === 'cost') return <Costs tab={tab} active={active} choice={choice} />
  return look === 'why' ? <WhySlow tab={tab} active={active} choice={choice} /> : look === 'slowest' ? <Slowest tab={tab} active={active} choice={choice} /> : <Now tab={tab} active={active} choice={choice} />
}

/** Asks first, then stops a query or closes a connection. */
export async function stopProcess(tab: Tab, p: ServerProcess, what: 'query' | 'connection'): Promise<boolean> {
  const profile = profileOf(tab.connectionId)
  const engine = profile?.engine
  const query = what === 'query'
  const yes = await ask({
    title: query ? 'Stop this query?' : engine === 'mongodb' ? 'End this transaction?' : `Close connection ${p.id}?`, confirm: query ? 'Stop query' : engine === 'mongodb' ? 'End transaction' : 'Close connection', danger: true, width: 560,
    body: (
      <>
        <p>It belongs to {p.user && <><strong>{p.user}</strong> from </>}{p.from}{p.app && `, ${p.app}`}, on <strong>{profile?.name}</strong>{profile?.environment === 'production' && ', which is marked as production'}. {query ? 'The program that sent it gets an error.' : engine === 'mongodb' ? 'Everything it changed is rolled back.' : engine === 'redis' ? 'The program loses its connection.' : 'A transaction it has open is rolled back, and the program loses its connection.'}</p>
        {p.sql && <code className="block">{p.sql.slice(0, 600)}</code>}
      </>
    ),
  })
  if (!yes) return false
  if (await attempt(async () => { await api.stopProcess(tab.connectionId, tab.id, p, what); return true })) toast(query ? 'Told the server to stop the query' : engine === 'mongodb' ? 'Ended the transaction' : `Closed connection ${p.id}`, 'good')
  return true
}

/** What the server is doing now, who waits for whom, and a way to stop it. */
function Now({ tab, active, choice }: { tab: Tab; active: boolean; choice: ReactElement | null }): ReactElement {
  const inSight = useShown()
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [list, setList] = useState<ServerProcess[] | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [find, setFind] = useState('')
  const { engine } = profile ?? {}
  // Redis is done with nearly every command before anyone could see it, so its clients are what there is to show.
  const [idle, setIdle] = useState(engine === 'redis')
  const [live, setLive] = useState(true)
  const [picked, setPicked] = useState<string | null>(null)
  const loading = useRef(false)

  const load = async (): Promise<void> => {
    if (loading.current) return
    loading.current = true
    try {
      setList(await api.activity(tab.connectionId, tab.id))
      setError(null)
    } catch (e) {
      setError(errorInfo(e))
      setLive(false)
    } finally {
      loading.current = false
    }
  }
  useEffect(() => void load(), [tab.id])
  useEffect(() => {
    if (!inSight || !live) return
    const timer = setInterval(() => { if (!document.hidden) void load() }, EVERY_MS)
    return () => clearInterval(timer)
  }, [inSight, live])
  useCommands({ refresh: () => void load() }, active)

  const blocks = new Map<string, number>()
  for (const p of list ?? []) for (const id of p.blockedBy) blocks.set(id, (blocks.get(id) ?? 0) + 1)
  const needle = find.trim().toLowerCase()
  const rank = (p: ServerProcess): number => (blocks.has(p.id) || p.blockedBy.length ? 0 : p.state === 'running' ? 1 : p.state === 'transaction' ? 2 : 3)
  const shown = (list ?? [])
    .filter((p) => (idle || p.state !== 'idle' || blocks.has(p.id)) && [p.id, p.user, p.from, p.database, p.app, p.sql].some((v) => v.toLowerCase().includes(needle)))
    .sort((a, b) => rank(a) - rank(b) || b.seconds - a.seconds || a.id.localeCompare(b.id, 'en', { numeric: true }))
  const hidden = (list ?? []).filter((p) => p.state === 'idle' && !blocks.has(p.id)).length
  const current = shown.find((p) => p.id === picked)

  const stop = async (p: ServerProcess, what: 'query' | 'connection'): Promise<void> => { if (await stopProcess(tab, p, what)) void load() }

  return (
    <div className="tab-body">
      <div className="toolbar">
        {choice}
        <div className="search"><Icon name="search" size={14} /><input aria-label="Filter connections" placeholder="Filter by user, database or query" value={find} onChange={(e) => setFind(e.target.value)} /></div>
        <label className="check"><input type="checkbox" checked={idle} onChange={(e) => setIdle(e.target.checked)} />Show idle{hidden > 0 && ` (${formatCount(hidden)})`}</label>
        <span className="grow" />
        <label className="check"><input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />Update every 3 seconds</label>
        <button className="quiet" onClick={() => void load()}><Icon name="refresh" />Refresh</button>
      </div>
      {error && <ErrorPanel error={error} />}
      <div className="activity">
        {!list ? !error && <p className="empty">Loading</p> : !shown.length ? <p className="empty">{needle ? 'Nothing matches.' : 'Nothing else is running on this server.'}</p> : (
          <table>
            <thead><tr><th>ID</th><th>User</th><th>Database</th><th>State</th><th className="num">For</th><th>Query</th></tr></thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.id} tabIndex={0} aria-selected={p.id === picked} onClick={() => setPicked(p.id)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicked(p.id) } }}>
                  <td className="mono">{p.id}</td>
                  <td title={p.app}>{p.user} <span className="muted">{p.from}</span></td>
                  <td>{p.database}</td>
                  <td>
                    {p.blockedBy.length ? <span className="bad">Waiting for {p.blockedBy.join(', ')}</span> : STATES[p.state]}
                    {blocks.has(p.id) && <span className="warn"> Blocks {blocks.get(p.id)}</span>}
                  </td>
                  <td className="num">{since(p.seconds)}</td>
                  <td className="sql mono">{p.state === 'running' || !p.sql ? '' : <span className="muted">Last: </span>}{p.sql.replace(/\s+/g, ' ').slice(0, 300)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {current && (
        <div className="process">
          <div className="toolbar">
            <strong>{engine === 'mongodb' && current.state === 'transaction' ? 'Session' : engine === 'clickhouse' || isStateless(engine) ? 'Query' : 'Connection'} {current.id}</strong>
            {engine !== 'mssql' && <button disabled={profile?.readOnly || (engine === 'redis' ? current.detail !== 'Waiting for data' : current.state !== 'running')} onClick={() => void stop(current, 'query')}><Icon name="stop" size={13} />Stop query</button>}
            {engine !== 'clickhouse' && !isStateless(engine) && <button disabled={profile?.readOnly || (engine === 'mongodb' && current.state !== 'transaction')} onClick={() => void stop(current, 'connection')}>{engine === 'mongodb' ? 'End transaction' : 'Close connection'}</button>}
            {current.sql && engine !== 'redis' && <button className="quiet" onClick={() => newQuery({ connectionId: tab.connectionId, database: current.database, sql: current.sql })}>Open as a query</button>}
            <span className="muted">{[current.app, current.detail].filter(Boolean).join(', ')}</span>
          </div>
          <code className="block">{current.sql || 'No query.'}</code>
        </div>
      )}
    </div>
  )
}
