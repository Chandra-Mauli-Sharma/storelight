import { useEffect, useState, type ReactElement } from 'react'
import { isSql, type DbErrorInfo } from '../../shared/types'
import { ago, duration, reportText, type SlowCause, type SlowReport } from '../../shared/whySlow'
import { stopProcess } from './ActivityTab'
import { useCommands } from './commands'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { Review } from './Slowest'
import { Sql } from './Sql'
import { catalogDatabase, newQuery, openTable, toast, useApp, type ActivityTab as Tab } from './state'

/** One look at everything that usually makes a server slow, with the likely cause first. */
export function WhySlow({ tab, active, choice }: { tab: Tab; active: boolean; choice: ReactElement }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [found, setFound] = useState<SlowReport | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [looking, setLooking] = useState(false)
  const [review, setReview] = useState<SlowCause | null>(null)
  const engine = profile?.engine
  const home = useApp((s) => s.connected[tab.connectionId]?.database ?? '')
  const look = async (): Promise<void> => {
    setLooking(true)
    setError(null)
    try { setFound(await api.whySlow(tab.connectionId, tab.id, '')) } catch (e) { setError(errorInfo(e)) }
    setLooking(false)
  }
  useEffect(() => void look(), [tab.id])
  useCommands({ refresh: () => { if (!looking) void look() } }, active)
  const stop = async (c: SlowCause, what: 'query' | 'connection'): Promise<void> => { if (await stopProcess(tab, c.process!, what)) void look() }
  const open = (sql: string, database = ''): void => newQuery({ connectionId: tab.connectionId, database, sql })
  const sure = found?.causes[0] && found.causes[0].score >= 250

  return (
    <div className="tab-body checkup">
      <div className="toolbar">
        {choice}
        <span className="grow" />
        {found && found.causes.length > 0 && <button className="quiet" onClick={() => { void api.copy(reportText(found)); toast('Copied') }}><Icon name="copy" />Copy</button>}
        <button className="quiet" disabled={looking} onClick={() => void look()}><Icon name="refresh" />Look again</button>
      </div>
      {error && <ErrorPanel error={error} />}
      <div className="checkup-page why" aria-busy={looking}>
        {looking && <p role="status" className="muted">Watching {profile?.name} for a few seconds</p>}
        {found && !looking && !found.causes.length && <><p className="checkup-good"><Icon name="check" />Nothing on this server stands out right now</p><p className="muted">No one waits for a lock, and no query or table takes much of its time. If a program is slow, look at the program itself or at the way between them, or look again while it is slow.</p></>}
        {found && !looking && found.causes.length > 0 && (
          <ol>
            {found.causes.map((c, i) => (
              <li key={i} data-first={i === 0 && sure ? 'true' : undefined}>
                {i === 0 && sure && <span className="why-first">Most likely the cause</span>}
                <h3>{c.title}</h3>
                <p>{c.detail}</p>
                {(c.process?.sql || c.query) && <Sql className="block" engine={engine} text={(c.process?.sql || c.query!.sql).slice(0, 3000)} />}
                {c.fix && <Sql className="block" engine={engine} text={c.fix} />}
                <div className="why-do">
                  {c.process?.state === 'running' && engine !== 'mssql' && <button disabled={profile?.readOnly} onClick={() => void stop(c, 'query')}>Stop query</button>}
                  {c.process && engine !== 'mongodb' && engine !== 'clickhouse' && <button disabled={profile?.readOnly} onClick={() => void stop(c, 'connection')}>Close connection</button>}
                  {c.query && <button onClick={() => setReview(c)}>What would help</button>}
                  {c.table && <button onClick={() => openTable(tab.connectionId, catalogDatabase(tab.connectionId, home), c.table!.schema, c.table!.name)}>Open the table</button>}
                  {c.fix && <button onClick={() => open(c.fix!)}>Open as a query</button>}
                  {!c.query && c.process?.sql && engine && isSql(engine) && <button className="quiet" onClick={() => open(c.process!.sql, c.process!.database)}>Open as a query</button>}
                </div>
              </li>
            ))}
          </ol>
        )}
        {found && !looking && (
          <div className="muted small">
            {found.busy !== null && <p>On average {found.busy < 0.05 ? 'almost no query was' : `${found.busy.toFixed(1)} queries were`} at work in {ago(found.span)}. A small question took {duration(found.roundTrip)} to be answered.</p>}
            {found.unseen.length > 0 && <><p>Not looked at:</p><ul>{found.unseen.map((u) => <li key={u}>{u}</li>)}</ul></>}
          </div>
        )}
      </div>
      {review?.query && <Review connection={tab.connectionId} query={review.query} onOpen={(sql) => { setReview(null); open(sql, review.query!.database) }} onClose={() => setReview(null)} />}
    </div>
  )
}
