import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { AssistantStatus } from '../../shared/assistant'
import { canComment, commentSql, describeQuestion, dictionary, MAX_TABLES, notesFrom, TABLES_AT_ONCE, type TableNotes } from '../../shared/describe'
import { hasSchemas, isSql, type DbErrorInfo, type TableDetail } from '../../shared/types'
import { SetUp } from './AskPanel'
import { Modal } from './dialogs'
import { Icon } from './icons'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, loadObjects, newQuery, openTable, setStatus, toast, useApp, type DescribeTab as Tab } from './state'

const EMPTY: TableNotes = { about: '', columns: {} }

/** Descriptions of every table and column, written by a person or by AI, to keep as comments or as a document. */
export function DescribeTab({ tab }: { tab: Tab }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const engine = profile?.engine ?? 'mysql'
  const database = catalogDatabase(tab.connectionId, tab.database)
  const [details, setDetails] = useState<TableDetail[] | null>(null)
  const [left, setLeft] = useState(0)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  /** Only what is new, by table. What is there already stays in the comments. */
  const [notes, setNotes] = useState<Record<string, TableNotes>>({})
  const [writing, setWriting] = useState<{ done: number; all: number } | null>(null)
  const [setup, setSetup] = useState<AssistantStatus | null>(null)
  const [search, setSearch] = useState('')
  const request = useRef<string | null>(null)
  /** The tables that AI has described, so that the next time goes on with the others. */
  const asked = useRef(new Set<string>())
  const latest = useRef(notes)
  latest.current = notes

  useEffect(() => {
    let gone = false
    void (async () => {
      try {
        const tables = (await loadObjects(tab.connectionId, tab.database, tab.schema)).filter((o) => o.kind === 'table')
        setLeft(Math.max(0, tables.length - MAX_TABLES))
        const found: TableDetail[] = []
        for (const t of tables.slice(0, MAX_TABLES)) {
          if (gone) return
          found.push(await api.table(tab.connectionId, database, tab.schema, t.name))
          if (found.length % 10 === 0) setDetails([...found])
        }
        if (!gone) setDetails(found)
      } catch (e) { if (!gone) setError(errorInfo(e)) }
    })()
    return () => { gone = true }
  }, [tab.id])

  const changed = Object.values(notes).reduce((n, t) => n + (t.about.trim() ? 1 : 0) + Object.values(t.columns).filter((c) => c.trim()).length, 0)
  useEffect(() => setStatus(tab.id, { edits: changed, running: writing !== null }), [changed, writing !== null])

  const stop = (): void => {
    if (request.current) void api.stopAssistant(request.current).catch(() => {})
    request.current = null
    setWriting(null)
  }
  useEffect(() => stop, [])

  const write = async (): Promise<void> => {
    if (!details || request.current) return
    const status = await attempt(() => api.assistant())
    if (!status) return
    if (!status.ready) return setSetup(status)
    // Only what has no description yet, from the server or from this tab.
    const missing = details.filter((d) => { const mine = latest.current[d.name]; return !mine?.about.trim() || d.columns.some((c) => !c.comment && !mine.columns[c.name]?.trim()) })
    const todo = missing.filter((d) => !asked.current.has(d.name))
    const list = todo.length ? todo : missing
    if (!list.length) return toast('Everything has a description')
    const run = crypto.randomUUID()
    request.current = run
    setWriting({ done: 0, all: list.length })
    try {
      for (let at = 0; at < list.length; at += TABLES_AT_ONCE) {
        const part = list.slice(at, at + TABLES_AT_ONCE)
        const answer = await api.askAssistant(tab.connectionId, { id: run, database: hasSchemas(engine) ? tab.database : tab.schema, turns: [{ role: 'user', text: describeQuestion(part.map((d) => d.name)) }], sql: '', error: '', extra: '', direct: true })
        if (request.current !== run) return
        const found = notesFrom(answer, part)
        if (!found.size) throw new Error('The answer had no descriptions in it. Try again.')
        for (const name of found.keys()) asked.current.add(name)
        setNotes((all) => {
          const next = { ...all }
          for (const d of part) {
            const given = found.get(d.name)
            if (!given) continue
            const mine = next[d.name] ?? EMPTY
            // Words of a person are never replaced.
            const fresh = Object.fromEntries(Object.entries(given.columns).filter(([name]) => !d.columns.find((c) => c.name === name)?.comment))
            next[d.name] = { about: mine.about.trim() || given.about, columns: { ...fresh, ...Object.fromEntries(Object.entries(mine.columns).filter(([, text]) => text.trim())) } }
          }
          return next
        })
        setWriting({ done: Math.min(list.length, at + part.length), all: list.length })
      }
    } catch (e) {
      if (request.current === run) toast(errorInfo(e).message, 'bad')
    } finally {
      if (request.current === run) { request.current = null; setWriting(null) }
    }
  }

  const change = (table: string, next: (n: TableNotes) => TableNotes): void => setNotes((all) => ({ ...all, [table]: next(all[table] ?? EMPTY) }))
  const showSql = async (): Promise<void> => {
    const sql = await attempt(async () => {
      const all: string[] = []
      for (const d of details ?? []) {
        const mine = notes[d.name]
        if (!mine) continue
        const create = engine === 'mysql' ? await api.definition(tab.connectionId, database, tab.schema, { name: d.name, kind: 'table' }) : ''
        all.push(...commentSql(d, mine, engine, create))
      }
      return all
    })
    if (!sql) return
    if (!sql.length) return toast('Nothing has changed')
    newQuery({ title: 'Comments', connectionId: tab.connectionId, database: tab.database, sql: engine === 'mssql' ? sql.join('\nGO\n') : `${sql.join(';\n')};` })
  }
  const saveDocument = async (): Promise<void> => {
    const name = engine === 'sqlite' ? (profile?.name ?? 'Database') : tab.schema
    const path = await attempt(() => api.saveText(`${name} tables.md`, dictionary(name, (details ?? []).map((detail) => ({ detail, notes: notes[detail.name] ?? EMPTY })))))
    if (path) toast('Saved the document', 'good')
  }

  const needle = search.trim().toLowerCase()
  const shown = (details ?? []).filter((d) => !needle || d.name.toLowerCase().includes(needle) || d.columns.some((c) => c.name.toLowerCase().includes(needle)))
  return (
    <div className="tab-body checkup describe">
      <div className="toolbar">
        <h2>{tab.title}</h2>
        <span className="grow" />
        {writing && <span className="muted" role="status">{writing.done} of {writing.all} tables</span>}
        {writing ? <button className="quiet" onClick={stop}><Icon name="stop" />Stop</button>
          : <button className="quiet" disabled={!details?.length} title="Sends the names and types of tables and columns, and no rows, to the AI service you chose" onClick={() => void write()}><Icon name="spark" />Write with AI</button>}
        <button className="quiet" disabled={!details?.length} onClick={() => void saveDocument()}><Icon name="download" />Save document</button>
        {canComment(engine) && !profile?.readOnly && <button className="primary" disabled={!changed || writing !== null} onClick={() => void showSql()}>Save as comments…</button>}
      </div>
      {error && <ErrorPanel error={error} />}
      {!details ? !error && <p className="empty">Reading the tables</p> : (
        <div className="checkup-page">
          {!details.length ? <p className="empty">There are no tables here yet.</p> : <>
            <p className="muted">{canComment(engine) ? 'Descriptions become comments in the database, which everyone who uses it can see. You check the SQL before it runs.' : `${isSql(engine) ? 'SQLite has' : 'This database has'} no comments, so save the descriptions as a document.`} AI writes from names and types only, so read what it says before you keep it.{left > 0 && ` ${left} more tables are not shown.`}</p>
            {details.length > 5 && <div className="search"><Icon name="search" size={14} /><input aria-label="Find a table or column" placeholder="Find a table or column" value={search} onChange={(e) => setSearch(e.target.value)} /></div>}
            {shown.map((d) => {
              const mine = notes[d.name] ?? EMPTY
              return (
                <section key={d.name} aria-label={d.name}>
                  <header><button className="link" title="Open the table" onClick={() => openTable(tab.connectionId, tab.database, tab.schema, d.name)}>{d.name}</button></header>
                  <textarea rows={1} aria-label={`About ${d.name}`} placeholder="What one row stands for" value={mine.about} onChange={(e) => change(d.name, (n) => ({ ...n, about: e.target.value }))} />
                  <ul>
                    {d.columns.map((c) => (
                      <li key={c.name}>
                        <span>{c.name}</span><span className="muted">{c.type}</span>
                        <input aria-label={`${d.name}.${c.name}`} value={mine.columns[c.name] ?? c.comment} data-new={mine.columns[c.name]?.trim() ? '' : undefined} onChange={(e) => change(d.name, (n) => ({ ...n, columns: { ...n.columns, [c.name]: e.target.value } }))} />
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}
          </>}
        </div>
      )}
      {setup && <Modal title="Set up Ask AI" width={460} onClose={() => setSetup(null)}><SetUp status={setup} onSaved={(s) => { setSetup(s.ready ? null : s); if (s.ready) void write() }} /></Modal>}
    </div>
  )
}
