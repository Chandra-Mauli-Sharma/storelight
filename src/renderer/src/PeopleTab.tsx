import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react'
import { PERSONAL } from '../../shared/personal'
import type { PeopleReport, PersonFound } from '../../shared/people'
import type { DbErrorInfo } from '../../shared/types'
import { formatCount } from './actions'
import { ask } from './dialogs'
import { Icon } from './icons'
import { useCommands } from './commands'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, newQuery, openTable, setState, toast, useApp, type PeopleTab as Tab } from './state'
import { useVeil } from './veil'

const rows = (n: number): string => `${formatCount(n)} ${n === 1 ? 'row' : 'rows'}`

/** Where personal data is kept, who can read it, and everything about one person. */
export function PeopleTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [report, setReport] = useState<PeopleReport | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const job = useRef('')
  useEffect(() => () => { if (job.current) void api.cancelExport(job.current).catch(() => {}) }, [])
  const work = async <T,>(what: (id: string) => Promise<T>): Promise<T | null> => {
    if (job.current) return null
    const id = crypto.randomUUID()
    job.current = id
    setBusy(true)
    setError(null)
    try { return await what(id) } catch (e) {
      const info = errorInfo(e)
      if (info.code !== 'STOPPED') setError(info)
      return null
    } finally { job.current = ''; setBusy(false) }
  }
  const load = async (): Promise<void> => {
    const next = await work((id) => api.findPeople(tab.connectionId, tab.database, tab.schema, id))
    if (next) setReport(next)
  }
  useEffect(() => void load(), [tab.id])
  useCommands({ refresh: () => void load() }, active)

  const [value, setValue] = useState('')
  const [person, setPerson] = useState<{ value: string; found: PersonFound } | null>(null)
  const search = async (e: FormEvent): Promise<void> => {
    e.preventDefault()
    if (!report || !value.trim()) return
    const found = await work((id) => api.findPerson(tab.connectionId, tab.database, tab.schema, value, report.columns.map(({ table, column, kind }) => ({ table, column, kind })), id))
    if (found) setPerson({ value: value.trim(), found })
  }
  const tables = useMemo(() => [...Map.groupBy(report?.columns ?? [], (c) => c.table)], [report])
  const keepFromAi = async (): Promise<void> => {
    const names = [...new Set(report!.columns.map((c) => c.column))]
    const status = await attempt(() => api.aiStatus())
    if (!status) return
    const own = status.hidden?.[tab.connectionId] ?? { tables: [], columns: [] }
    const fresh = names.filter((n) => !own.columns.some((c) => c.toLowerCase() === n.toLowerCase()))
    if (!fresh.length) return toast('AI tools cannot see any of them already')
    const yes = await ask({ title: `Keep ${fresh.length === 1 ? 'this column' : `these ${fresh.length} columns`} from AI tools?`, confirm: 'Keep private', body: <><p>{fresh.join(', ')}</p><p className="muted">AI tools and Ask AI cannot read a column with one of these names in any table of {profile?.name}. You can change this on the MCP page.</p></> })
    if (!yes) return
    const { enabled, access, limits, rules } = status
    if (await attempt(() => api.saveAi({ enabled, access, ...(limits ? { limits } : {}), ...(rules ? { rules } : {}), hidden: { ...status.hidden, [tab.connectionId]: { ...own, columns: [...own.columns, ...fresh] } } }))) toast('AI tools cannot see them now', 'good')
  }
  return (
    <div className="tab-body checkup people">
      <div className="toolbar">
        <h2>{tab.title}</h2>
        <span className="grow" />
        {report && report.columns.length > 0 && <button className="quiet" onClick={() => void keepFromAi()}><Icon name="lock" />Keep these from AI tools</button>}
        {busy ? <button className="quiet" onClick={() => void api.cancelExport(job.current)}><Icon name="stop" />Stop</button> : <button className="quiet" onClick={() => void load()}><Icon name="refresh" />Look again</button>}
      </div>
      {error && <ErrorPanel error={error} />}
      {!report ? !error && <p className="empty">Looking through the tables</p> : (
        <div className="checkup-page">
          <p className="muted">{report.columns.length ? `${formatCount(report.columns.length)} ${report.columns.length === 1 ? 'column holds' : 'columns hold'} something about people, in ${formatCount(tables.length)} of ${formatCount(report.tables)} tables and views.` : 'No column looks as if it holds something about people.'} This goes by names of columns and by their first rows, so free text such as notes is not found.</p>
          {report.columns.length > 0 && (
            <section aria-label="One person">
              <header><h3>Everything about one person</h3></header>
              <p className="muted">For someone who asks what you keep about them, or wants it gone. Enter their email address, phone number, or another value that is theirs alone.</p>
              <form className="people-search" onSubmit={(e) => void search(e)}>
                <input aria-label="Email address, phone number or name" placeholder="asha@example.com" spellCheck={false} value={value} onChange={(e) => setValue(e.target.value)} />
                <button className="primary" disabled={busy || !value.trim()}>{busy ? 'Looking' : 'Find'}</button>
              </form>
              {person && <Person key={person.value} {...person} tab={tab} readOnly={profile?.readOnly ?? false} />}
            </section>
          )}
          {tables.map(([table, columns]) => (
            <section key={table} aria-label={table}>
              <header><h3><button className="link" title="Open the table" onClick={() => openTable(tab.connectionId, tab.database, tab.schema, table)}>{table}</button></h3><span className="count">{columns.length}</span></header>
              <ul className="people-columns">
                {columns.map((c) => {
                  const names = c.readers.map((r) => report.readers[r]!)
                  const few = names.filter((r) => !r.all)
                  return (
                    <li key={c.column} aria-label={c.column}>
                      <strong>{c.column}</strong><span>{PERSONAL[c.kind]}</span>
                      <span className="muted" title={names.map((r) => r.name).join('\n')}>{names.length ? `Read by ${[...few.slice(0, 6).map((r) => (r.role ? `${r.name} (role)` : r.name)), ...(few.length > 6 ? [`${few.length - 6} more`] : []), ...(names.length > few.length ? [`${names.length - few.length} that ${names.length - few.length === 1 ? 'reads' : 'read'} everything`] : [])].join(', ')}` : ''}</span>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
          {report.readers.some((r) => r.all) && <p className="muted small">These read everything: {report.readers.filter((r) => r.all).map((r) => r.name).join(', ')}.</p>}
          {report.note && <p className="muted small">{report.note}</p>}
          {report.skipped.length > 0 && <p className="muted small">The rows of these could not be read, so only names were looked at: {report.skipped.map((s) => s.table).join(', ')}.</p>}
        </div>
      )}
    </div>
  )
}

function Person({ value, found, tab, readOnly }: { value: string; found: PersonFound; tab: Tab; readOnly: boolean }): ReactElement {
  if (!found.tables.length) return <p role="status">Nothing is kept about {value} in the columns below.</p>
  const total = found.tables.reduce((n, t) => n + t.rows.length, 0)
  const save = async (): Promise<void> => {
    const data = Object.fromEntries(found.tables.map((t) => [t.name, t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i] ?? null])))]))
    if (await attempt(() => api.saveText('personal-data.json', JSON.stringify(data, null, 2)))) toast('Saved everything about this person', 'good')
  }
  const rehearse = (sql: string): void => setState({ rehearsing: { connection: tab.connectionId, database: tab.database, sql } })
  const open = (): void => void newQuery({ title: 'One person', connectionId: tab.connectionId, database: tab.database, whole: true, sql: `-- Removes every row about this person.\n${found.remove}${found.blank ? `\n\n-- Or keeps the rows and empties what is personal in them:\n-- ${found.blank.replaceAll('\n', '\n-- ')}` : ''}` })
  return (
    <div className="person" role="region" aria-label={`What is kept about ${value}`}>
      <p><strong>{rows(total)}</strong> in {found.tables.length === 1 ? 'one table' : `${found.tables.length} tables`}.</p>
      {found.tables.map((t) => <PersonRows key={t.name} table={t} />)}
      <div className="person-actions">
        <button onClick={() => void save()}><Icon name="download" />Save all of it</button>
        {!readOnly && found.blank && <button title="See every row before and after, before anything is saved" onClick={() => rehearse(found.blank)}>Empty what is personal…</button>}
        {!readOnly && <button title="See every row before and after, before anything is saved" onClick={() => rehearse(found.remove)}>Remove the rows…</button>}
        <button className="quiet" onClick={open}>Open the SQL</button>
      </div>
      {found.notes.map((n) => <p key={n} className="muted small">{n}</p>)}
      <p className="muted small">Backups, logs, exports and other databases are not looked at.</p>
    </div>
  )
}

function PersonRows({ table: t }: { table: PersonFound['tables'][number] }): ReactElement {
  const columns = useMemo(() => t.columns.map((name) => ({ name, type: '', kind: 'text' as const })), [t])
  const veil = useVeil(columns, t.rows, t.name)
  return (
    <details open={t.by !== undefined}>
      <summary><strong>{t.name}</strong> <span className="muted">{rows(t.rows.length)}{t.by ? `, by ${t.by}` : t.guessed ? ', by the name of a column' : ''}</span></summary>
      <div className="affects-rows"><table>
        <thead><tr>{t.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{veil.rows.slice(0, 100).map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{typeof c === 'string' ? c.slice(0, 80) : <i className="muted">NULL</i>}</td>)}</tr>)}</tbody>
      </table></div>
      {t.rows.length > 100 && <p className="muted small">The first 100 are shown. A saved file holds all of them.</p>}
    </details>
  )
}
