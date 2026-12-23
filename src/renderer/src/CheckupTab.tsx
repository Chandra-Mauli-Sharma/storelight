import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { readAnswer, type AssistantStatus } from '../../shared/assistant'
import { CHECKUP_QUESTION, findingsOf, findingsText, sizeText, type CheckReport, type FindingKind } from '../../shared/checkup'
import type { DbErrorInfo } from '../../shared/types'
import { formatCount } from './actions'
import { inline, SetUp } from './AskPanel'
import { Modal } from './dialogs'
import { useCommands } from './commands'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { newQuery, openTable, useApp, type CheckupTab as Tab } from './state'

const ABOUT: Record<FindingKind, { title: string; why: string }> = {
  counter: { title: 'Running out of numbers', why: 'When a counting column reaches its highest number, no more rows can be added. Change it to a larger type in time, together with the columns that point at it.' },
  broken: { title: 'Unfinished indexes', why: 'Building these failed, so they slow down writing and help no query. Check first that one is not being built right now.' },
  'no-key': { title: 'No primary key', why: 'Without a key, single rows cannot be told apart. That makes changes, replication and copies slow or unsafe. Pick the column that names a row, or add one.' },
  storage: { title: 'Old storage', why: 'These tables have no transactions and can be damaged by a crash. Converting copies the table, so do it at a quiet time.' },
  'no-index': { title: 'Links without an index', why: 'Joining along these foreign keys, or deleting a row that they point at, reads the whole table.' },
  dead: { title: 'Old rows that take room', why: 'Changed and deleted rows leave old versions behind. The server usually cleans up by itself, and has fallen behind here.' },
  double: { title: 'Indexes that do the same work', why: 'Each of them makes writing slower and takes room, while another index can answer the same queries.' },
  unused: { title: 'Indexes that nothing uses', why: 'The server has not read them, but updates them with every change. Think of copies of this server and of reports that run once a month before you drop one.' },
}

/** What could be better about the keys and indexes of a database, and which tables are the largest. */
interface Advice { id: string; text: string; writing: boolean; problem?: string }

export function CheckupTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [report, setReport] = useState<CheckReport | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const loading = useRef(false)
  const [busy, setBusy] = useState(false)
  const engine = profile?.engine ?? 'mysql'

  const [advice, setAdvice] = useState<Advice | null>(null)
  const [setup, setSetup] = useState<AssistantStatus | null>(null)
  const latest = useRef<Advice | null>(null)
  latest.current = advice
  const stop = (): void => { if (latest.current?.writing) void api.stopAssistant(latest.current.id).catch(() => {}) }
  useEffect(() => stop, [])
  useEffect(() => window.bridge.onAssistantText(({ id, text }) => setAdvice((a) => (a?.id === id && a.writing ? { ...a, text: a.text + (text ?? '') } : a))), [])
  const advise = async (): Promise<void> => {
    if (!report || latest.current?.writing) return
    const id = crypto.randomUUID()
    const change = (next: Partial<Advice>): void => setAdvice((a) => (a?.id === id ? { ...a, ...next } : a))
    try {
      const status = await api.assistant()
      if (!status.ready) return setSetup(status)
      setAdvice({ id, text: '', writing: true })
      const text = await api.askAssistant(tab.connectionId, { id, database: tab.database, turns: [{ role: 'user', text: CHECKUP_QUESTION }], sql: '', error: '', extra: findingsText(report, findingsOf(report, tab.schema, engine)), direct: true })
      change({ text, writing: false })
    } catch (e) {
      const { message } = errorInfo(e)
      setAdvice((a) => ({ id, text: a?.id === id ? a.text : '', writing: false, problem: message }))
    }
  }

  const load = async (): Promise<void> => {
    if (loading.current) return
    loading.current = true
    setBusy(true)
    try {
      setReport(await api.checkUp(tab.connectionId, tab.database, tab.schema))
      setError(null)
    } catch (e) {
      setError(errorInfo(e))
    } finally {
      loading.current = false
      setBusy(false)
    }
  }
  useEffect(() => void load(), [tab.id])
  useCommands({ refresh: () => void load() }, active)

  const found = useMemo(() => (report ? [...Map.groupBy(findingsOf(report, tab.schema, engine), (f) => f.kind)] : []), [report, engine, tab.schema])
  const total = found.reduce((n, [, all]) => n + all.length, 0)
  const largest = (report?.tables ?? []).filter((t) => t.bytes).toSorted((a, b) => b.bytes! - a.bytes!).slice(0, 10)
  const all = (report?.tables ?? []).reduce((n, t) => n + (t.bytes ?? 0), 0)
  const show = (sql: string[]): void => void newQuery({ title: 'Check-up', connectionId: tab.connectionId, database: tab.database, sql: sql.join('\n') })
  const since = report?.since ? new Date(report.since) : null
  const counted = report?.indexes.some((i) => i.uses !== null) ?? false
  if (setup) return <><div className="tab-body" /><Modal title="Set up Ask AI" width={460} onClose={() => setSetup(null)}><SetUp status={setup} onSaved={(s) => { setSetup(s.ready ? null : s); if (s.ready) void advise() }} /></Modal></>
  return (
    <div className="tab-body checkup">
      <div className="toolbar">
        <h2>{tab.title}</h2>
        <span className="grow" />
        {report && <span className="muted">{formatCount(report.tables.length)} {report.tables.length === 1 ? 'table' : 'tables'}{all ? `, ${sizeText(all)}` : ''}</span>}
        {total > 0 && <button className="quiet" disabled={advice?.writing} title="Sends these findings, with the names of tables and columns, to the AI service you chose" onClick={() => void advise()}><Icon name="spark" />What to do first</button>}
        <button className="quiet" disabled={busy} onClick={() => void load()}><Icon name="refresh" />Check again</button>
      </div>
      {error && <ErrorPanel error={error} />}
      {!report ? !error && <p className="empty">Checking</p> : (
        <div className="checkup-page">
          {!report.tables.length ? <p className="empty">There are no tables here yet.</p>
            : !total ? <p className="checkup-good"><Icon name="check" size={18} />Nothing to improve here.</p>
            : <p className="muted">{total === 1 ? 'One thing' : `${total} things`} to look at. Nothing is changed until you run the SQL yourself.</p>}
          {advice && (
            <section className="advice" aria-label="What to do first" aria-live="polite" aria-busy={advice.writing}>
              <header><Icon name="spark" /><h3>What to do first</h3><span className="grow" />
                {advice.writing ? <button className="quiet" onClick={stop}><Icon name="stop" />Stop</button> : <button className="icon-button" aria-label="Close the advice" title="Close" onClick={() => setAdvice(null)}><Icon name="close" size={13} /></button>}
              </header>
              {readAnswer(advice.text).map((part, i) => (part.type === 'text' ? <p key={i}>{inline(part.text)}</p> : <code key={i} className="block">{part.text}</code>))}
              {advice.writing && !advice.text && <p className="muted ask-wait" role="status"><span className="spinner" />Thinking</p>}
              {advice.problem && <p className="outcome" role="alert">{advice.problem}</p>}
            </section>
          )}
          {found.map(([kind, items]) => {
            const sql = items.flatMap((f) => (f.sql ? [f.sql] : []))
            return (
              <section key={kind} aria-label={ABOUT[kind].title}>
                <header><h3>{ABOUT[kind].title}</h3><span className="count">{items.length}</span><span className="grow" />{sql.length > 1 && <button className="quiet" onClick={() => show(sql)}>Open all the SQL</button>}</header>
                <p className="muted">{ABOUT[kind].why}{kind === 'unused' && (since ? ` The server has counted since ${since.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${Date.now() - since.getTime() < 7 * 86_400_000 ? ', which is too short to be sure' : ''}.` : ' The server does not say since when it counts.')}</p>
                <ul>
                  {items.map((f, i) => (
                    <li key={i}>
                      <button className="link" title="Open the table" onClick={() => openTable(tab.connectionId, tab.database, tab.schema, f.table)}>{f.table}</button>
                      <span>{f.what}</span>
                      <span className="muted num">{f.bytes ? sizeText(f.bytes) : ''}</span>
                      {f.sql ? <button aria-label={`Show the SQL for ${f.table}`} onClick={() => show([f.sql!])}>Show SQL</button> : <span />}
                    </li>
                  ))}
                </ul>
              </section>
            )
          })}
          {largest.length > 1 && (
            <section aria-label="Largest tables">
              <header><h3>Largest tables</h3></header>
              <p className="muted">With their indexes.</p>
              <ul className="sizes">
                {largest.map((t) => (
                  <li key={t.name}>
                    <button className="link" title="Open the table" onClick={() => openTable(tab.connectionId, tab.database, tab.schema, t.name)}>{t.name}</button>
                    <span className="size-bar" aria-hidden="true"><i style={{ width: `${Math.max(0.5, (t.bytes! / largest[0]!.bytes!) * 100)}%` }} /></span>
                    <span className="num">{sizeText(t.bytes!)}</span>
                    <span className="muted num">{t.rows === null ? '' : t.rows === 0 ? 'no rows' : `about ${formatCount(t.rows)} ${t.rows === 1 ? 'row' : 'rows'}`}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {report.tables.length > 0 && !counted && <p className="muted small">{engine === 'sqlite' ? 'SQLite does not count how often indexes are used, so unused ones are not listed.' : 'This server does not say how often indexes are used, or this user may not see it, so unused ones are not listed.'}</p>}
        </div>
      )}
    </div>
  )
}
