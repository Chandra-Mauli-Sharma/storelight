import { useEffect, useState, type ReactElement } from 'react'
import type { DbErrorInfo, SlowQueries, SlowQuery } from '../../shared/types'
import { formatCount } from './actions'
import { useCommands } from './commands'
import { Icon } from './icons'
import { useKnown } from './known'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { ReviewDialog } from './ReviewDialog'
import { Sql } from './Sql'
import { catalogDatabase, newQuery, useApp, type ActivityTab as Tab } from './state'

const LOOKS = { ms: 'Most time in all', mean: 'Longest for one run', calls: 'Most runs' } as const
type Look = keyof typeof LOOKS
const mean = (q: SlowQuery): number => q.ms / q.calls
export function duration(ms: number): string {
  if (ms < 1) return `${ms.toPrecision(2)} ms`
  if (ms < 1000) return `${ms < 10 ? ms.toFixed(1) : Math.round(ms)} ms`
  if (ms < 120_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 0)} s`
  return ms < 7_200_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`
}

/** What the numbers alone say about a statement. */
export function hints(q: SlowQuery): string[] {
  const out: string[] = []
  const each = q.read / q.calls
  const per = q.read / Math.max(q.given, q.calls)
  if (!q.readsPages && each >= 1000 && per >= 100) out.push(`It reads about ${formatCount(Math.round(per))} rows for each row that it gives or changes. An index on the columns in WHERE or JOIN usually helps.`)
  if (q.readsPages && each >= 1000) out.push(`Each run looks at about ${formatCount(Math.round(each))} pages of data. An index on the columns in WHERE or JOIN may help.`)
  if (q.noIndex && !out.length && each >= 100) out.push('It runs without using an index.')
  if (q.calls >= 1000 && mean(q) < 5) out.push(`One run is quick, but there are ${formatCount(q.calls)} of them. See if a program can ask for many rows at once, or keep the answer for a while.`)
  if (q.longest !== null && q.longest > 1000 && q.longest > mean(q) * 20) out.push(`The longest run took ${duration(q.longest)}, much more than usual. It may have waited for a lock, or some values may match many more rows.`)
  return out
}

/** The statements that cost a server the most time since it began to count. */
export function Slowest({ tab, active, choice }: { tab: Tab; active: boolean; choice: ReactElement | null }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [found, setFound] = useState<SlowQueries | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [find, setFind] = useState('')
  const [look, setLook] = useState<Look>('ms')
  const [picked, setPicked] = useState<SlowQuery | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const load = async (): Promise<void> => {
    setError(null)
    setPicked(null)
    try { setFound(await api.slowest(tab.connectionId, tab.id, '')) } catch (e) { setError(errorInfo(e)) }
  }
  useEffect(() => void load(), [tab.id])
  useCommands({ refresh: () => void load() }, active)

  const value = (q: SlowQuery): number => (look === 'mean' ? mean(q) : q[look])
  const needle = find.trim().toLowerCase()
  const shown = (found?.queries ?? []).filter((q) => [q.sql, q.database, q.user].some((v) => v.toLowerCase().includes(needle))).sort((a, b) => value(b) - value(a))
  const { missing } = found ?? {}
  const open = (sql: string, database = ''): void => newQuery({ connectionId: tab.connectionId, database, sql })
  return (
    <div className="tab-body">
      <div className="toolbar">
        {choice}
        <div className="search"><Icon name="search" size={14} /><input aria-label="Filter queries" placeholder="Filter by query, database or user" value={find} onChange={(e) => setFind(e.target.value)} /></div>
        <select aria-label="Order by" value={look} onChange={(e) => setLook(e.target.value as Look)}>{Object.entries(LOOKS).map(([k, name]) => <option key={k} value={k}>{name}</option>)}</select>
        <span className="grow" />
        {found?.since && <span className="muted">Counted since {found.since.slice(0, 16).replace(/[T/]/, ' ')}</span>}
        <button className="quiet" onClick={() => void load()}><Icon name="refresh" />Refresh</button>
      </div>
      {error && <ErrorPanel error={error} />}
      <div className="activity">
        {missing ? (
          <div className="empty">
            <p>{missing.message}</p>
            {missing.sql && <><Sql className="block" engine={profile!.engine} text={missing.sql} /><p><button onClick={() => open(missing.sql!)}>Open as a query</button></p></>}
          </div>
        ) : !found ? !error && <p className="empty">Loading</p> : !shown.length ? <p className="empty">{needle ? 'Nothing matches.' : 'The server has not counted any queries yet.'}</p> : (
          <table>
            <thead><tr><th>Query</th><th>Database</th><th className="num">Share</th><th className="num">In all</th><th className="num">Runs</th><th className="num">One run</th></tr></thead>
            <tbody>
              {shown.map((q, i) => {
                const share = found.total ? (q.ms / found.total) * 100 : 0
                return (
                  <tr key={i} tabIndex={0} aria-selected={q === picked} onClick={() => setPicked(q)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicked(q) } }}>
                    <td className="sql mono">{q.sql.replace(/\s+/g, ' ').slice(0, 300)}</td>
                    <td>{q.database || q.user}</td>
                    <td className="num share"><span className="bar" aria-hidden="true"><i style={{ width: `${share}%` }} /></span>{share < 1 ? '<1' : Math.round(share)}%</td>
                    <td className="num">{duration(q.ms)}</td>
                    <td className="num">{formatCount(q.calls)}</td>
                    <td className="num">{duration(mean(q))}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
      {picked && (
        <div className="process" role="region" aria-label="Query">
          <div className="toolbar">
            <button className="primary" onClick={() => setReviewing(true)}>What would help</button>
            <button onClick={() => open(picked.sql, picked.database)}>Open as a query</button>
            <span className="grow" />
            <span className="muted">{[picked.user, picked.longest !== null && `longest run ${duration(picked.longest)}`, picked.read > 0 && `${formatCount(picked.read)} ${picked.readsPages ? 'pages' : 'rows'} read`, picked.given > 0 && `${formatCount(picked.given)} rows given or changed`].filter(Boolean).join(', ')}</span>
          </div>
          {hints(picked).map((h) => <p key={h} className="hint-line"><Icon name="schedule" size={14} />{h}</p>)}
          <Sql className="block" engine={profile!.engine} text={picked.sql} />
        </div>
      )}
      {reviewing && picked && <Review connection={tab.connectionId} query={picked} onOpen={(sql) => { setReviewing(false); open(sql, picked.database) }} onClose={() => setReviewing(false)} />}
    </div>
  )
}

function Review({ connection, query, onOpen, onClose }: { connection: string; query: SlowQuery; onOpen: (sql: string) => void; onClose: () => void }): ReactElement {
  const engine = useApp((s) => s.profiles.find((p) => p.id === connection)!.engine)
  const database = catalogDatabase(connection, query.database)
  const { names } = useKnown(connection, query.database, engine)
  const [text, setText] = useState(query.sql)
  return <ReviewDialog connection={connection} database={database} engine={engine} sql={query.sql} known={names} onFix={setText} onAsk={undefined} onClose={() => (text === query.sql ? onClose() : onOpen(text))} />
}
