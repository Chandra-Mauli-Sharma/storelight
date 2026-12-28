import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { coverCell, personalColumns } from '../../shared/personal'
import { asScript } from '../../shared/sql'
import { CHANGES_AT_ONCE, changesSql, forgetSql, HISTORY_TABLE, historyProblem, historyState, isLeftOut, keepSql, lookSql, putBack, readChange, renewSql, stopSql, touched, type HistoryEngine, type HistoryFilter, type KeptChange } from '../../shared/tableHistory'
import type { Cell, DbErrorInfo, ProfileSummary, TableDetail } from '../../shared/types'
import { cellText, formatCount } from './actions'
import { ask, Modal } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { undoStatement } from './saveRows'
import { Sql } from './Sql'
import { attempt, catalogDatabase, loadObjects, rowsChanged, toast, useApp } from './state'

const SAYS = { insert: 'Added', update: 'Changed', delete: 'Deleted', empty: 'Emptied' } as const
const when = (at: string): string => { const d = new Date(at); return Number.isNaN(d.getTime()) ? at : d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }) }
/** What is told about SQL Server and others before the triggers are made. */
const CARE: Record<HistoryEngine, string> = {
  postgres: 'Emptying the table with TRUNCATE is noted, without its rows.',
  mysql: 'Changes that a foreign key makes by itself, such as ON DELETE CASCADE, and TRUNCATE are not seen by triggers of MySQL and MariaDB. When another program renames or removes a column, writing to the table fails until you press Renew here.',
  mssql: 'TRUNCATE is not seen. A program that writes with OUTPUT and without INTO, as some versions of Entity Framework do, cannot write to a table that has a trigger. When another program renames or removes a column, writing to the table fails until you press Renew here.',
  sqlite: 'SQLite has no accounts, so it is not known who made a change. A column cannot be removed while the history is kept.',
}

/** Every change of a table, or of one of its rows, and a way back. */
export function HistoryDialog({ profile, database, schema, table, row, onClose }: { profile: ProfileSummary; database: string; schema: string; table: string; row?: Record<string, string>; onClose: () => void }): ReactElement {
  const engine = profile.engine as HistoryEngine
  const [detail, setDetail] = useState<TableDetail | null>(null)
  const [state, setLook] = useState<'off' | 'on' | 'old' | null>(null)
  const [found, setFound] = useState<string[]>([])
  const [changes, setChanges] = useState<KeptChange[]>([])
  const [more, setMore] = useState(false)
  const [filter, setFilter] = useState<HistoryFilter>(row ? { key: row } : {})
  const [people, setPeople] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const { veil, personal } = useApp((s) => s.settings)
  const slot = useRef(`history-${crypto.randomUUID()}`)
  const turn = useRef(0)

  const run = async (sql: string): Promise<Cell[][]> => {
    const { outcomes } = await api.run(profile.id, { tab: slot.current, database, script: sql, maxRows: CHANGES_AT_ONCE, manualCommit: false, repeated: true })
    const failed = outcomes.find((o) => o.error)?.error
    if (failed) throw Object.assign(new Error(failed.message), { info: failed })
    return outcomes.at(-1)!.results[0]?.rows ?? []
  }
  /** Reads everything again, or the changes after those that are shown. */
  const read = async (next: HistoryFilter, skip = 0): Promise<void> => {
    const mine = ++turn.current
    setBusy(true)
    setError(null)
    try {
      const d = await api.table(profile.id, catalogDatabase(profile.id, database), schema, table)
      const look = (await run(lookSql(schema, table, engine))).map((r) => r.map((c) => (c === null ? null : cellText(c))))
      const now = historyState(look, d, engine)
      // Without the triggers there may still be changes from before, or no such table at all.
      const rows = (await run(changesSql(d, next, engine, skip)).catch((e: unknown) => { if (now === 'off') return []; throw e })).map(readChange)
      if (mine !== turn.current) return
      setDetail(d); setLook(now); setFound(look.map((l) => l[0]!))
      setChanges((all) => (skip ? [...all, ...rows] : rows))
      setMore(rows.length === CHANGES_AT_ONCE)
      setPeople((all) => [...new Set([...all, ...rows.flatMap((c) => (c.who ? [c.who] : []))])].sort())
    } catch (e) {
      if (mine === turn.current) setError(e instanceof Error && 'info' in e ? e.info as DbErrorInfo : errorInfo(e))
    } finally {
      if (mine === turn.current) setBusy(false)
    }
  }
  useEffect(() => { void read(filter); return () => void api.closeTab(profile.id, slot.current).catch(() => {}) }, [])
  const choose = (next: HistoryFilter): void => { setFilter(next); void read(next) }

  const apply = async (statements: string[], said: string): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await api.applySchema(profile.id, database, statements)
      toast(said, 'good')
      void attempt(() => loadObjects(profile.id, database, schema, true))
      await read(filter)
    } catch (e) { setError(errorInfo(e)); setBusy(false) }
  }
  const stop = async (): Promise<void> => {
    const answer = await ask({ title: `Stop keeping the history of ${table}?`, confirm: 'Stop', body: <p>New changes are not kept any more. The {changes.length ? 'changes kept so far stay in' : 'table'} <code>{HISTORY_TABLE}</code> {changes.length ? 'until you delete them' : 'stays'}.</p> })
    if (answer) await apply(stopSql(schema, table, engine, found), 'The history is not kept any more')
  }
  const forget = async (days: number | null): Promise<void> => {
    const answer = await ask({ title: days ? `Delete changes older than ${days} days?` : 'Delete the whole history?', confirm: 'Delete', danger: true, body: <p>{days ? `What was kept about ${table} more than ${days} days ago is deleted.` : `Everything that was kept about ${table} is deleted.`} The rows of {table} itself stay. This cannot be undone.</p> })
    if (answer) await apply([forgetSql(schema, table, engine, days)], 'Deleted')
  }
  const back = async (change: KeptChange): Promise<void> => {
    const put = putBack(change, detail!, engine)
    if ('problem' in put) return toast(put.problem, 'bad')
    if (await undoStatement(profile, slot.current, database, { schema, table, changes: [put.change] }, setBusy)) { rowsChanged(profile.id, database, schema, table); await read(filter) }
  }

  // The names decide what is personal, and the values that are shown.
  const kinds = useMemo(() => {
    if (!veil || !detail) return new Map<string, ReturnType<typeof personalColumns>[number]>()
    const rows = changes.flatMap((c) => [c.before, c.after]).filter((r) => r !== null).map((r) => detail.columns.map((c) => r[c.name] ?? null))
    const all = personalColumns(detail.columns, rows, personal, table)
    return new Map(detail.columns.map((c, i) => [c.name, all[i]!]))
  }, [veil, personal, detail, changes])
  const shown = (column: string, value: string | null): ReactElement => {
    if (value === null) return <em className="muted">NULL</em>
    const text = veil ? cellText(coverCell(value, kinds.get(column) ?? null, personal, detail?.columns.find((c) => c.name === column)?.kind === 'json')) : value
    return <span title={text.slice(0, 2000)}>{text === '' ? <em className="muted">empty</em> : text.length > 160 ? `${text.slice(0, 160)}…` : text}</span>
  }
  const keyShown = (change: KeptChange): string => {
    const own = change.after ?? change.before
    return detail && own ? detail.rowKey.map((k) => { const v = own[k] ?? ''; return `${k} ${veil ? cellText(coverCell(v, kinds.get(k) ?? null, personal)) : v}` }).join(', ') : ''
  }

  const problem = detail ? historyProblem(detail, engine) : null
  const names = detail?.columns.map((c) => c.name) ?? []
  const left = detail?.columns.filter((c) => isLeftOut(c, engine)).map((c) => c.name) ?? []
  const start = state === 'off' && !changes.length && !row && !filter.what && !filter.who
  return (
    <Modal title={row ? `History of one row of ${table}` : `History of ${table}`} width={780} onClose={onClose} footer={<>
      {state === 'on' && !profile.readOnly && <button disabled={busy} onClick={() => void stop()}>Stop keeping it</button>}
      {changes.length > 0 && !profile.readOnly && <>
        <button disabled={busy} onClick={() => void forget(90)}>Delete older than 90 days</button>
        <button disabled={busy} onClick={() => void forget(null)}>Delete all</button>
      </>}
      <span className="grow" />
      <button onClick={onClose}>Close</button>
      {state === 'off' && !problem && <button className="primary" disabled={busy || profile.readOnly} onClick={() => void apply(keepSql(detail!, engine), 'From now on every change is kept')}>Keep every change</button>}
    </>}>
      {error && <ErrorPanel error={error} />}
      {state === null && !error && <p className="muted" role="status"><span className="spinner" /> Looking</p>}
      {state === 'old' && !problem && <p className="outcome past-old"><span>The table changed since the history was set up, so new changes may be kept wrongly or not at all.</span><button disabled={busy || profile.readOnly} onClick={() => void apply(renewSql(detail!, engine, found), 'The history fits the table again')}>Renew</button></p>}
      {problem && <p className="outcome">{problem}</p>}
      {state === 'off' && !problem && !start && <p className="muted">New changes are not kept. {changes.length ? 'These are from before.' : ''}</p>}
      {start && !problem && detail && <>
        <p>See who changed a row, when, and what was there before, and put it back. The database itself writes this down with triggers, so changes by your own programs count too, also while Storelight is closed. It begins now: earlier changes are not known.</p>
        <p>Each change is stored once more, with the row before and after, in the table <code>{HISTORY_TABLE}</code> beside this one. That takes room and makes writing a little slower. It also keeps personal data of rows that you delete here, until you delete the history too.{left.length ? ` Left out, because the values are too large or have no exact text: ${left.join(', ')}.` : ''}</p>
        <p className="muted small">{CARE[engine]}</p>
        {profile.environment === 'production' && <p><strong>{profile.name}</strong> is marked as production.</p>}
        {profile.readOnly && <p className="muted">This connection is read-only, so the history cannot be started here.</p>}
        <details><summary>The SQL that runs</summary><Sql className="block tall" engine={engine} text={keepSql(detail, engine).map((s) => asScript(s, engine).text).join('\n\n')} /></details>
      </>}
      {state !== null && !start && !problem && <>
        <div className="past-filter">
          <select aria-label="Kind of change" value={filter.what ?? ''} disabled={busy} onChange={(e) => { const { what: _, ...rest } = filter; choose(e.target.value ? { ...rest, what: e.target.value } : rest) }}>
            <option value="">All changes</option><option value="insert">Added rows</option><option value="update">Changed rows</option><option value="delete">Deleted rows</option>
          </select>
          {people.length > 0 && <select aria-label="Changed by" value={filter.who ?? ''} disabled={busy} onChange={(e) => { const { who: _, ...rest } = filter; choose(e.target.value ? { ...rest, who: e.target.value } : rest) }}><option value="">By anyone</option>{people.map((p) => <option key={p}>{p}</option>)}</select>}
          <span className="grow" />
          <button className="icon-button" aria-label="Read the changes again" title="Read again" disabled={busy} onClick={() => void read(filter)}><Icon name="refresh" /></button>
        </div>
        {!changes.length && !busy && <p className="empty">{filter.what || filter.who ? 'No change like that was kept.' : 'Nothing changed yet since the history is kept.'}</p>}
        <ol className="past-list" aria-label="Changes">
          {changes.map((c) => (
            <li key={c.id}>
              <header>
                <strong data-what={c.what}>{SAYS[c.what]}</strong><span>{keyShown(c)}</span>
                <span className="grow" />
                <span className="muted small">{when(c.at)}{c.who ? `, ${c.who}` : ''}{c.app ? ` with ${c.app}` : ''}</span>
                {c.what !== 'empty' && !profile.readOnly && <button className="link" disabled={busy} aria-label={`Put back ${keyShown(c)}`} onClick={() => void back(c)}>{c.what === 'insert' ? 'Take out…' : 'Put back…'}</button>}
              </header>
              {c.what === 'empty' ? <p className="muted">Every row was removed at once.</p> : <Values rows={touched(c, names)} what={c.what} shown={shown} />}
            </li>
          ))}
        </ol>
        {more && <button className="link" disabled={busy} onClick={() => void read(filter, changes.length)}>Show {formatCount(CHANGES_AT_ONCE)} more</button>}
      </>}
    </Modal>
  )
}

/** Of a changed row only what changed, and of the others the first values until all are asked for. */
function Values({ rows, what, shown }: { rows: ReturnType<typeof touched>; what: KeptChange['what']; shown: (column: string, value: string | null) => ReactElement }): ReactElement {
  const [all, setAll] = useState(false)
  const few = what === 'update' ? 12 : 4
  const list = all ? rows : rows.slice(0, few)
  return (
    <dl>
      {list.map((t) => <div key={t.column}><dt>{t.column}</dt><dd>{what === 'update' ? <><del>{shown(t.column, t.from)}</del> <span className="muted">→</span> {shown(t.column, t.to)}</> : shown(t.column, what === 'delete' ? t.from : t.to)}</dd></div>)}
      {rows.length > list.length && <button className="link small" onClick={() => setAll(true)}>{rows.length - list.length} more</button>}
    </dl>
  )
}
