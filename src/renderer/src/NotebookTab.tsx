import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { chartOf } from '../../shared/dashboard'
import { blocksOf, fromMarkdown, MAX_CELLS, newCell, notebookQuestion, toMarkdown, type Notebook, type NotebookCell } from '../../shared/notebook'
import { missingName } from '../../shared/sharing'
import type { DbErrorInfo, Engine, ResultSet } from '../../shared/types'
import { confirmRun, connect, formatCount, formatDuration } from './actions'
import { AskPanel, inline, type AskHandle } from './AskPanel'
import { ChartView } from './ChartView'
import { useCommands } from './commands'
import { ask } from './dialogs'
import type { Known } from './dialects'
import { Editor, type EditorHandle } from './Editor'
import { useVeil } from './veil'
import { Grid, type CellRef } from './Grid'
import { Icon } from './icons'
import { titled } from './shortcuts'
import { useKnown } from './known'
import { ContextMenu, type MenuItem } from './menu'
import { withParams } from './params'
import { ErrorPanel } from './QueryTab'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, dropTabs, getState, openTable, renameNotebookTabs, setState, setStatus, toast, useApp, type NotebookTab as Tab } from './state'

/** What the last run of a cell gave. It is not kept when the tab closes. */
interface Ran {
  /** The text of the cell at that time. */
  text: string
  sets: ResultSet[]
  error?: { info: DbErrorInfo; sql: string }
  ms: number
}
interface Act {
  change: (id: string, part: Partial<NotebookCell>) => void
  add: (kind: NotebookCell['kind'], after: string | null) => void
  move: (id: string, by: number) => void
  remove: (id: string) => void
  run: (id: string) => void
  fix: (error: DbErrorInfo, sql: string) => void
  focus: (id: string) => void
  editor: (id: string, handle: EditorHandle | null) => void
  open: (schema: string, table: string) => void
}

export function NotebookTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const [book, setBook] = useState<Notebook | null | undefined>(undefined)
  const latest = useRef<Notebook | null | undefined>(undefined)
  const [ran, setRan] = useState<ReadonlyMap<string, Ran>>(new Map())
  const [running, setRunning] = useState<string | null>(null)
  const busy = useRef(false)
  const stopped = useRef(false)
  /** The cell that the person was in last. */
  const [at, setAt] = useState<string | null>(null)
  const [added, setAdded] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const [writing, setWriting] = useState<string | null>(null)
  const asker = useRef<AskHandle>(null)
  const editors = useRef(new Map<string, EditorHandle>())
  const profiles = useApp((s) => s.profiles)
  const settings = useApp((s) => s.settings)
  const profile = profiles.find((p) => p.id === book?.connectionId)
  const info = useApp((s) => (profile ? s.connected[profile.id] : undefined))
  const engine = profile?.engine ?? 'mysql'
  const database = book?.database || info?.database || ''
  const { schema, names } = useKnown(profile?.id ?? null, book?.database ?? '', engine)

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const save = (): void => {
    clearTimeout(timer.current)
    timer.current = undefined
    const now = latest.current
    // The name may have been changed in the list in the meantime.
    if (!now) return
    const named = { ...now, name: getState().tabs.find((t) => t.id === tab.id)?.title ?? now.name }
    void attempt(() => api.saveNotebook(named).catch(async (error: unknown) => {
      if (errorInfo(error).code !== 'SHARED_CHANGED') throw error
      // Someone else has another version, so this one goes on as a notebook of its own.
      if (latest.current && latest.current.id !== named.id) return void (await api.saveNotebook(latest.current))
      const { shared: _shared, ...own } = latest.current ?? named
      const copy = { ...own, id: crypto.randomUUID(), name: `${named.name} (my copy)`.slice(0, 200) }
      latest.current = copy
      setBook(copy)
      setState((s) => ({ tabs: s.tabs.map((t) => (t.id === tab.id && t.type === 'notebook' ? { ...t, notebookId: copy.id, title: copy.name } : t)) }))
      await api.saveNotebook(copy)
      toast(`Someone else changed “${named.name}” in the shared folder, so yours is now “${copy.name}”.`)
    }))
  }
  const change = (next: (n: Notebook) => Notebook): void => {
    if (!latest.current) return
    latest.current = next(latest.current)
    setBook(latest.current)
    clearTimeout(timer.current)
    timer.current = setTimeout(save, 400)
  }
  useEffect(() => {
    void attempt(() => api.notebooks()).then(async (all) => {
      const found = all?.find((n) => n.id === tab.notebookId) ?? null
      latest.current = found
      setBook(found)
      // A tab from the last time connects to nothing by itself.
      if (found?.connectionId && tab.fresh && getState().profiles.some((p) => p.id === found.connectionId)) await connect(found.connectionId)
    })
    return () => {
      if (timer.current) save()
      const id = latest.current?.connectionId
      if (id && getState().connected[id]) void api.closeTab(id, tab.id).catch(() => {})
    }
  }, [])

  const runCell = async (id: string): Promise<boolean> => {
    const now = latest.current!
    const cell = now.cells.find((c) => c.id === id)
    const place = getState().profiles.find((p) => p.id === now.connectionId)
    if (!cell?.text.trim() || !place) return true
    const script = await withParams(cell.text, place.engine)
    if (script === null || !(await confirmRun(script, place, now.database))) return false
    const from = performance.now()
    const put = (value: Omit<Ran, 'text' | 'ms'>): void => setRan((all) => new Map(all).set(id, { ...value, text: cell.text, ms: performance.now() - from }))
    setRunning(id)
    try {
      const report = await api.run(place.id, { tab: tab.id, database: now.database, script, maxRows: getState().settings.maxRows, manualCommit: false })
      const bad = report.outcomes.find((o) => o.error)
      put({ sets: report.outcomes.flatMap((o) => o.results), ...(bad ? { error: { info: bad.error!, sql: bad.sql } } : {}) })
      return !bad
    } catch (error) {
      put({ sets: [], error: { info: errorInfo(error), sql: script } })
      return false
    }
  }
  /** Runs these cells from top to bottom, up to the first that fails. */
  const run = async (ids: string[]): Promise<void> => {
    if (busy.current || !latest.current) return
    const id = latest.current.connectionId
    if (!id || !profiles.some((p) => p.id === id)) return toast('Choose a connection first.', 'bad')
    busy.current = true
    stopped.current = false
    setStatus(tab.id, { running: true })
    try {
      if (!(await connect(id))) return
      for (const cell of ids) if (stopped.current || !(await runCell(cell))) break
    } finally {
      busy.current = false
      setRunning(null)
      setStatus(tab.id, { running: false })
    }
  }
  const queries = (): string[] => latest.current?.cells.filter((c) => c.kind === 'query' && c.text.trim()).map((c) => c.id) ?? []
  const stop = (): void => {
    stopped.current = true
    const id = latest.current?.connectionId
    if (busy.current && id) void attempt(() => api.cancel(id, tab.id))
  }
  const add = (cell: NotebookCell, after: string | null): boolean => {
    if (!latest.current || latest.current.cells.length >= MAX_CELLS) { toast(`A notebook holds up to ${MAX_CELLS} cells.`, 'bad'); return false }
    setAdded(cell.id)
    change((n) => ({ ...n, cells: after === null ? [cell, ...n.cells] : n.cells.flatMap((c) => (c.id === after ? [c, cell] : [c])) }))
    return true
  }
  const fix = async (error: DbErrorInfo, sql: string): Promise<void> => {
    setAsking(true)
    // The panel is there after the next frame, when it was closed.
    await new Promise(requestAnimationFrame)
    asker.current?.ask('This query failed. Fix it.', { sql, error: [error.message, error.detail, error.hint].filter(Boolean).join('\n') })
  }
  const actions: Act = {
    open: (place, table) => { if (profile) openTable(profile.id, catalogDatabase(profile.id, database), place, table) },
    change: (id, part) => change((n) => ({ ...n, cells: n.cells.map((c) => (c.id === id ? { ...c, ...part } : c)) })),
    add: (kind, after) => void add(newCell(kind), after),
    move: (id, by) => change((n) => {
      const from = n.cells.findIndex((c) => c.id === id)
      const cells = n.cells.toSpliced(from, 1)
      cells.splice(from + by, 0, n.cells[from]!)
      return { ...n, cells }
    }),
    remove: (id) => {
      const place = latest.current!.cells.findIndex((c) => c.id === id)
      const cell = latest.current!.cells[place]!
      change((n) => ({ ...n, cells: n.cells.filter((c) => c.id !== id) }))
      if (cell.text.trim()) toast('Cell removed', 'info', { label: 'Undo', run: () => change((n) => ({ ...n, cells: n.cells.toSpliced(place, 0, cell) })) })
    },
    run: (id) => void run([id]),
    fix: (error, sql) => void fix(error, sql),
    focus: setAt,
    editor: (id, handle) => { if (handle) editors.current.set(id, handle); else editors.current.delete(id) },
  }
  // The cells keep the same functions, so that a key in one of them does not draw them all again.
  const newest = useRef(actions)
  newest.current = actions
  const act = useMemo<Act>(() => ({
    change: (...a) => newest.current.change(...a), add: (...a) => newest.current.add(...a), move: (...a) => newest.current.move(...a), remove: (...a) => newest.current.remove(...a),
    run: (...a) => newest.current.run(...a), fix: (...a) => newest.current.fix(...a), focus: (...a) => newest.current.focus(...a), editor: (...a) => newest.current.editor(...a), open: (...a) => newest.current.open(...a),
  }), [])

  const current = book?.cells.find((c) => c.id === at && c.kind === 'query')
  /** Puts an answer in the cell that it is about, or in a new one. Returns the cell. */
  const useAnswer = (code: string, old: string): string | null => {
    const cell = old ? latest.current?.cells.find((c) => c.kind === 'query' && c.text.includes(old)) : latest.current?.cells.find((c) => c.id === at && c.kind === 'query' && !c.text.trim())
    if (cell) {
      const editor = editors.current.get(cell.id)
      editor?.replace(old ? cell.text.replace(old, () => code) : code)
      return cell.id
    }
    const made = newCell('query', code)
    return add(made, at && latest.current?.cells.some((c) => c.id === at) ? at : (latest.current?.cells.at(-1)?.id ?? null)) ? made.id : null
  }

  const write = async (): Promise<void> => {
    if (writing || !latest.current) return
    if (!profile) return toast('Choose a connection first.', 'bad')
    if (!(await api.assistant().catch(() => null))?.ready) { setAsking(true); return toast('Set up Ask AI first.') }
    const draft = { text: '' }
    if (!(await ask({ title: 'Write with AI', confirm: 'Write', width: 540, body: <WriteField draft={draft} /> })) || !draft.text.trim()) return
    const id = crypto.randomUUID()
    try {
      if (!(await connect(profile.id))) return
      setWriting(id)
      const present = latest.current.cells.some((c) => c.text.trim()) ? toMarkdown(latest.current, engine, new Map()) : ''
      const answer = await api.askAssistant(profile.id, { id, database, turns: [{ role: 'user', text: notebookQuestion(draft.text.trim(), present) }], sql: '', error: '', extra: '', direct: true })
      const { cells } = fromMarkdown(answer, engine)
      if (!cells.some((c) => c.kind === 'query')) return toast(answer.trim().slice(0, 300) || 'There were no queries in the answer.', 'bad')
      change((n) => ({ ...n, cells: [...n.cells.filter((c) => c.text.trim()), ...cells].slice(0, MAX_CELLS) }))
    } catch (error) {
      toast(errorInfo(error).message, 'bad')
    } finally {
      setWriting(null)
    }
  }
  const markdown = (): string => toMarkdown({ ...latest.current!, name: tab.title }, engine, new Map([...ran].map(([id, r]) => [id, r.sets])))
  const saveFile = async (): Promise<void> => { if (await attempt(() => api.saveText(`${tab.title.replace(/[/\\:]/g, '-')}.md`, markdown()))) toast('Saved', 'good') }
  const rename = async (): Promise<void> => {
    const name = (await ask({ title: `Rename ${tab.title}`, confirm: 'Rename', input: { label: 'Name', value: tab.title } }))?.text.trim()
    if (!name || name === tab.title) return
    renameNotebookTabs(tab.notebookId, name.slice(0, 200))
    change((n) => ({ ...n, name: name.slice(0, 200) }))
  }
  const place = (connectionId: string, next: string): void => {
    const old = latest.current?.connectionId
    if (old && old !== connectionId) void api.closeTab(old, tab.id).catch(() => {})
    setRan(new Map())
    change((n) => ({ ...n, connectionId, database: next }))
  }
  useCommands({
    run: () => { const cell = latest.current?.cells.find((c) => c.id === at); if (cell?.kind === 'query') void run([cell.id]) }, 'run-all': () => void run(queries()), cancel: stop,
    'ask-ai': () => setAsking((open) => !open), 'write-query': () => setAsking(true), 'save-file': () => void saveFile(),
  }, active)

  if (book === undefined) return <p className="empty">Loading</p>
  if (book === null) return <div className="asleep"><Icon name="notebook" size={28} /><strong>{tab.title}</strong><span className="muted">This notebook was removed.</span><button onClick={() => dropTabs([tab.id])}>Close</button></div>
  const shown = current && ran.get(current.id)
  const set = shown?.sets.findLast((s) => s.columns.length)
  return (
    <div className="tab-body notebook">
      <div className="toolbar">
        <h2 title={tab.title}>{tab.title}</h2>
        <button className="icon-button" aria-label="Rename this notebook" title="Rename" onClick={() => void rename()}><Icon name="edit" size={14} /></button>
        {running ? <button className="stop" onClick={stop}><Icon name="stop" />Stop</button> : <button className="primary" disabled={!book.cells.some((c) => c.kind === 'query' && c.text.trim())} onClick={() => void run(queries())}><Icon name="play" />Run all</button>}
        <button className="quiet" aria-pressed={asking} onClick={() => setAsking(!asking)}><Icon name="spark" />Ask AI</button>
        {writing ? <button className="quiet" role="status" title="Stop" onClick={() => void api.stopAssistant(writing)}><span className="spinner" />Writing. Stop</button> : <button className="quiet" onClick={() => void write()}>Write with AI</button>}
        <span className="grow" />
        <button className="icon-button" aria-label="Copy as Markdown" title="Copy as Markdown, with the results" onClick={() => { void api.copy(markdown()); toast('Copied') }}><Icon name="copy" /></button>
        <button className="icon-button" aria-label="Save as Markdown" title="Save as a Markdown file, with the results" onClick={() => void saveFile()}><Icon name="download" /></button>
        <select aria-label="Connection" value={profile?.id ?? ''} disabled={running !== null} onChange={(e) => { place(e.target.value, getState().connected[e.target.value]?.database ?? ''); void connect(e.target.value) }}>
          <option value="" disabled>{missingName(book.connectionId) ? `${missingName(book.connectionId)} (not here)` : 'Choose a connection'}</option>
          {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {info && info.databases.length > 0 && (
          <select aria-label="Database" value={database} disabled={running !== null} onChange={(e) => place(profile!.id, e.target.value)}>
            {!database && <option value="">No database</option>}
            {info.databases.map((d) => <option key={d}>{d}</option>)}
          </select>
        )}
      </div>
      <div className="with-ask">
        <div className="notebook-page">
          <Adder after={null} act={act} quiet={book.cells.length > 0} />
          {book.cells.map((cell, i) => (
            <Cell key={cell.id} cell={cell} act={act} ran={ran.get(cell.id)} running={running === cell.id} locked={running !== null} first={i === 0} last={i === book.cells.length - 1}
              engine={engine} schema={schema} known={names} fontSize={settings.fontSize} wrap={settings.wrapLines} checks={settings.checkNames} fresh={added === cell.id} current={at === cell.id} />
          ))}
        </div>
        {asking && <AskPanel ref={asker} connection={profile?.id ?? null} database={book.database} current={() => current?.text.trim() ?? ''} result={set ? { sql: shown!.text, set } : null} connect={() => (profile ? connect(profile.id) : Promise.resolve(false))}
          onUse={useAnswer} onRun={(code, old) => { const id = useAnswer(code, old); if (id) void run([id]) }} catalog={names.catalog} keys={names.keys} onClose={() => setAsking(false)} />}
      </div>
    </div>
  )
}

function WriteField({ draft }: { draft: { text: string } }): ReactElement {
  const [text, setText] = useState('')
  return (
    <div className="pin-form">
      <textarea aria-label="What do you want to find out?" autoFocus rows={3} value={text} placeholder="Why did sales drop in November? Look at regions, products and returning customers" onChange={(e) => { setText(e.target.value); draft.text = e.target.value }} />
      <p className="muted small">It adds text and queries to this notebook, and runs none of them. The service gets your words, what the notebook says, and the names, types and comments of tables and columns.</p>
    </div>
  )
}

function Adder({ after, act, quiet = true }: { after: string | null; act: Act; /** Shows only when the mouse is near. */ quiet?: boolean }): ReactElement {
  return (
    <div className="cell-add" data-quiet={quiet ? '' : undefined}>
      <button onClick={() => act.add('query', after)}><Icon name="plus" size={12} />Query</button>
      <button onClick={() => act.add('text', after)}><Icon name="plus" size={12} />Text</button>
    </div>
  )
}

interface CellProps {
  cell: NotebookCell
  act: Act
  ran: Ran | undefined
  running: boolean
  /** Some cell is running. */
  locked: boolean
  first: boolean
  last: boolean
  engine: Engine
  schema: Record<string, string[]>
  known: Known
  fontSize: number
  wrap: boolean
  checks: boolean
  /** It was added just now, so it takes the cursor. */
  fresh: boolean
  current: boolean
}
const Cell = memo(function Cell({ cell, act, ran, running, locked, first, last, engine, schema, known, fontSize, wrap, checks, fresh, current }: CellProps): ReactElement {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [editing, setEditing] = useState(cell.kind === 'text' && !cell.text.trim() && fresh)
  const name = cell.kind === 'text' ? 'text' : 'query'
  const items: MenuItem[] = [
    { label: 'Move up', disabled: first, run: () => act.move(cell.id, -1) },
    { label: 'Move down', disabled: last, run: () => act.move(cell.id, 1) }, 'line',
    { label: 'Remove', danger: true, disabled: running, run: () => act.remove(cell.id) },
  ]
  return (
    <>
      <section className="cell" aria-label={cell.kind === 'text' ? 'Text' : 'Query'} data-kind={cell.kind} data-current={current ? '' : undefined} onFocusCapture={() => act.focus(cell.id)}>
        <div className="cell-side">
          {cell.kind === 'query' && <button className="icon-button" aria-label="Run this query" title={titled('Run', 'run')} disabled={locked || !cell.text.trim()} onClick={() => act.run(cell.id)}>{running ? <span className="spinner" /> : <Icon name="play" size={14} />}</button>}
          <button className="icon-button" aria-label={`Options for this ${name}`} aria-haspopup="menu" title="Options" onClick={(e) => { const { left, bottom } = e.currentTarget.getBoundingClientRect(); setMenu({ x: left, y: bottom + 4 }) }}><Icon name="more" size={14} /></button>
        </div>
        <div className="cell-main">
          {cell.kind === 'query' ? (
            <>
              <Editor ref={(handle) => act.editor(cell.id, handle)} initial={cell.text} engine={engine} schema={schema} known={known} offers={false} checks={checks} onOpen={act.open} fontSize={fontSize} wrap={wrap} still={!fresh} onChange={(text) => act.change(cell.id, { text })} />
              {ran && <Results ran={ran} cell={cell} engine={engine} act={act} />}
            </>
          ) : editing ? (
            <textarea aria-label="Text" autoFocus rows={Math.max(3, cell.text.split('\n').length + 1)} value={cell.text} placeholder="Notes in Markdown: # heading, **bold**, - list" onChange={(e) => act.change(cell.id, { text: e.target.value })}
              onBlur={() => setEditing(false)} onKeyDown={(e) => { if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); e.stopPropagation(); setEditing(false) } }} />
          ) : (
            <div className="prose" role="button" tabIndex={0} aria-label="Edit this text" title="Click to edit" onClick={() => { if (!getSelection()?.toString()) setEditing(true) }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); setEditing(true) } }}>
              {cell.text.trim() ? <Prose text={cell.text} /> : <p className="muted">Empty. Click to write.</p>}
            </div>
          )}
        </div>
      </section>
      <Adder after={cell.id} act={act} quiet={!last} />
      {menu && <ContextMenu {...menu} items={items} close={() => setMenu(null)} />}
    </>
  )
})

function Prose({ text }: { text: string }): ReactElement {
  const blocks = useMemo(() => blocksOf(text), [text])
  return <>{blocks.map((b, i) => {
    if (b.type === 'line') return <hr key={i} />
    if (b.type === 'code') return <pre key={i}>{b.text}</pre>
    if (b.type === 'quote') return <blockquote key={i}>{inline(b.text)}</blockquote>
    if (b.type === 'heading') { const H = `h${b.level + 2}` as 'h3' | 'h4' | 'h5'; return <H key={i}>{inline(b.text)}</H> }
    if (b.type === 'list') { const items = b.items.map((x, n) => <li key={n}>{inline(x)}</li>); return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul> }
    return <p key={i}>{inline(b.text)}</p>
  })}</>
}

function Results({ ran, cell, engine, act }: { ran: Ran; cell: NotebookCell; engine: Engine; act: Act }): ReactElement {
  const drawn = ran.sets.findLast((s) => s.columns.length && s.rows.length)
  const chart = drawn && cell.chart ? chartOf(cell, drawn.columns, drawn.rows) : null
  const rows = ran.sets.reduce((n, s) => n + s.rows.length, 0)
  const affected = ran.sets.reduce((n, s) => n + (s.columns.length ? 0 : (s.affected ?? 0)), 0)
  return (
    <div className="cell-results">
      {ran.sets.map((set, i) => (!set.columns.length ? null : chart && set === drawn
        ? <div key={i} className="cell-chart"><ChartView set={set} config={chart} onChange={(config) => act.change(cell.id, { chart: { config, columns: set.columns.map((c) => c.name) } })} /></div>
        : <Table key={i} set={set} engine={engine} />))}
      {ran.error && <ErrorPanel error={ran.error.info} onFix={() => act.fix(ran.error!.info, ran.error!.sql)} />}
      {(!ran.error || drawn || ran.text !== cell.text) && <p className="cell-note muted">
        {!ran.error && <span>{ran.sets.some((s) => s.columns.length) ? `${formatCount(rows)} ${rows === 1 ? 'row' : 'rows'}${ran.sets.some((s) => s.truncated) ? ', and there are more' : ''}` : `${formatCount(affected)} changed`}, {formatDuration(ran.ms)}</span>}
        {ran.text !== cell.text && <span>The query was changed after this run</span>}
        <span className="grow" />
        {drawn && <button className="link" onClick={() => act.change(cell.id, { chart: cell.chart ? undefined : { config: chartOf({}, drawn.columns, drawn.rows), columns: drawn.columns.map((c) => c.name) } })}>{cell.chart ? 'Show as a table' : 'Show as a chart'}</button>}
      </p>}
    </div>
  )
}

export function Table({ set, engine }: { set: ResultSet; engine: Engine }): ReactElement {
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  const veil = useVeil(set.columns, set.rows)
  if (!set.rows.length) return <p className="cell-note muted">No rows</p>
  return <div className="with-inspector cell-table" style={{ '--rows': set.rows.length } as CSSProperties}><Grid engine={engine} columns={veil.columns} rows={veil.rows} personal={veil.kinds} selection={selection} onSelect={setSelection} hidden={hidden} onHide={setHidden} /></div>
}
