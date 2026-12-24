import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { format } from 'sql-formatter'
import { suggestChart, type ChartConfig } from '../../shared/chart'
import { extensionOf, formatter } from '../../shared/export'
import { compactPlan, explainSql, planStyle, readPlan, type PlanNode } from '../../shared/plan'
import { judge, splitStatements, statementAt, asScript } from '../../shared/sql'
import { hasSchemas, isClipped, isRelational, isSql, mainSchema, type Cell, type DbErrorInfo, type Engine, type ExportFormat, type ProfileSummary, type ResultSet, type ResultSource, type RowChange, type RunReport } from '../../shared/types'
import { confirmRun, connect, formatCount, formatDuration, hasClipped } from './actions'
import { AskPanel, type AskHandle } from './AskPanel'
import { ChartView } from './ChartView'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { Editor, type EditorHandle } from './Editor'
import { ExportMenu, ExportStatus, useExport } from './ExportMenu'
import { Grid, Inspector, NothingPicked, type CellRef, isBlock, SelectionSummary } from './Grid'
import { Sql } from './Sql'
import type { KnownTable } from '../../shared/entities'
import { NOTHING_KNOWN, type Known } from './dialects'
import { useUndo } from './undo'
import { PinDialog } from './Dashboards'
import { newSchedule, ScheduleDialog } from './Schedules'
import { ColumnPanel } from './ColumnPanel'
import { RepeatButton, useRepeat } from './Repeat'
import { summariseRows } from '../../shared/columnSummary'
import { changedCells } from '../../shared/watch'
import { commentAt, queryFrom, writingQuestion } from '../../shared/assistant'
import { optionsOf } from '../../shared/options'
import { Keys } from './shortcuts'
import { Icon } from './icons'
import { FasterDialog } from './FasterDialog'
import { PlanView } from './PlanView'
import { withParams } from './params'
import { useShown } from './shown'
import { api, errorInfo } from './request'
import { putRowsBack, saveRows } from './saveRows'
import { attempt, catalogDatabase, getState, objectsKey, refreshObjects, setStatus, toast, updateQuery, useApp, type QueryTab as Tab } from './state'

type Result =
  | { sql: string; /** With its :names, when values were filled in. */ written?: string; set: ResultSet; error?: undefined; plan?: undefined }
  | { sql: string; set?: undefined; error: DbErrorInfo; plan?: undefined }
  | { sql: string; set?: undefined; error?: undefined; plan: { nodes: PlanNode[]; measured: boolean } }

export function QueryTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const profiles = useApp((s) => s.profiles)
  const connected = useApp((s) => s.connected)
  const settings = useApp((s) => s.settings)
  const status = useApp((s) => s.status[tab.id])
  const profile = profiles.find((p) => p.id === tab.connectionId)
  const info = tab.connectionId ? connected[tab.connectionId] : undefined
  const engine = profile?.engine ?? 'mysql'

  const editor = useRef<EditorHandle>(null)
  const [schema, setSchema] = useState<Record<string, string[]>>({})
  const [names, setNames] = useState<Known>(NOTHING_KNOWN)
  const [results, setResults] = useState<Result[]>([])
  const [skipped, setSkipped] = useState(0)
  const [shown, setShown] = useState(0)
  const [manual, setManual] = useState(false)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [split, setSplit] = useState(45)
  const pane = useRef<HTMLDivElement>(null)
  const [asking, setAsking] = useState(false)
  const asker = useRef<AskHandle>(null)
  /** Ask AI is set up, so the editor may offer to write a query from a comment. */
  const [aiReady, setAiReady] = useState(false)
  useEffect(() => { if (active) void api.assistant().then((s) => setAiReady(s.ready), () => {}) }, [active, asking])
  const busy = useRef(false)
  const running = startedAt !== null
  /** Row changes that are not saved yet, by the result they belong to. */
  const [drafts, setDrafts] = useState<Map<ResultSet, RowDrafts>>(new Map())
  const unsaved = [...drafts.values()].reduce((sum, d) => sum + countDrafts(d), 0)
  useEffect(() => setStatus(tab.id, { edits: unsaved }), [unsaved, tab.id])
  /** A new result takes the place of the old ones, so ask first when that would lose changes. */
  const leaveEdits = async (): Promise<boolean> => {
    if (!unsaved) return true
    const yes = await ask({ title: 'Discard your changes?', body: <p>You have {unsaved} unsaved {unsaved === 1 ? 'change' : 'changes'} in the results.</p>, confirm: 'Discard', danger: true })
    if (yes) setDrafts(new Map())
    return yes !== null
  }
  /** The chart stays when a query runs again and returns the same columns. */
  const [chart, setChart] = useState<ChartMemory | null>(null)

  const database = tab.database || info?.database || ''
  // A new or changed table in the sidebar is worth completing too.
  const known = useApp((s) => (tab.connectionId ? s.objects[objectsKey(tab.connectionId, database, hasSchemas(engine) ? mainSchema(engine) : database)] : undefined))
  useEffect(() => {
    if (!info || !tab.connectionId) return
    let stale = false
    const id = tab.connectionId
    const at = catalogDatabase(id, database)
    const main = hasSchemas(engine) ? mainSchema(engine) : database
    const places = !hasSchemas(engine) ? (database ? [database] : []) : info.schemas.filter((s) => !['pg_catalog', 'information_schema', 'sys', 'INFORMATION_SCHEMA'].includes(s)).slice(0, 5)
    const read = async (place: string): Promise<KnownTable[]> => {
      // The columns come from both, because only the first knows the views and only the second knows the types.
      const [columns, drawn] = await Promise.all([api.columns(id, at, place), isRelational(engine) ? api.diagram(id, at, place).catch(() => null) : null])
      const types = new Map(drawn?.tables.map((t) => [t.name, new Map(t.columns.map((c) => [c.name, c.type]))]))
      if (drawn && place === main) setNames((n) => (stale ? n : { ...n, keys: drawn.keys }))
      return Object.entries(columns).map(([name, list]) => ({
        schema: place, name, ...(place === main && known?.some((o) => o.name === name && o.kind.includes('view')) ? { view: true } : {}),
        columns: list.map((c) => { const type = types.get(name)?.get(c); return { name: c, ...(type ? { type } : {}) } }),
      }))
    }
    void Promise.all(places.map(read))
      .then((all) => {
        if (stale) return
        const tables = all.flat()
        // Tables of the main schema go last, because a later name takes the place of an earlier one.
        const merged: Record<string, string[]> = {}
        for (const t of tables.toReversed()) {
          const columns = t.columns.map((c) => c.name)
          merged[t.name] = columns
          if (hasSchemas(engine) && t.schema !== main) merged[`${t.schema}.${t.name}`] = columns
        }
        setSchema(merged)
        const routines = (known ?? []).filter((o) => o.kind === 'function' || o.kind === 'procedure').map((o) => ({ name: o.name, detail: o.kind, ...(o.rows ? { table: true } : {}) }))
        setNames((n) => ({ ...n, catalog: { main, schemas: hasSchemas(engine) ? info.schemas : engine === 'sqlite' ? [] : info.databases, tables, routines }, load: read }))
      })
      .catch(() => {}) // Completion is a convenience, so a failure is not worth a message.
    return () => { stale = true }
  }, [info, tab.connectionId, database, engine, known])

  const run = async (all: boolean): Promise<void> => {
    if (busy.current || !editor.current) return
    if (!profile) return toast('Choose a connection first.', 'bad')
    const text = editor.current.text()
    const selection = editor.current.selection()
    const everything = all || tab.whole === true
    const statement = everything ? null : statementAt(text, engine, editor.current.cursor())
    const single = statement && asScript(statement.sql, engine)
    const target = selection && !all ? selection : everything ? { text, start: 0 } : single && { text: single.text, start: statement.start - single.lead }
    if (!target?.text.trim()) return
    busy.current = true
    try {
      if (!(await leaveEdits()) || !(await connect(profile.id))) return
      const script = await withParams(target.text, engine)
      if (script === null || !(await confirmRun(script, profile, tab.database))) return
      setStartedAt(Date.now())
      setStatus(tab.id, { running: true })
      const report: RunReport = await api.run(profile.id, {
        tab: tab.id, database: tab.database, script, maxRows: getState().settings.maxRows, manualCommit: manual && isRelational(engine),
      })
      // The statements as they were written, with their names, when values were filled in.
      const written = script === target.text ? [] : splitStatements(target.text, engine).map((s) => s.sql)
      const asWritten = written.length === report.outcomes.length + report.skipped
      const next = report.outcomes.flatMap((o, i): Result[] => [
        ...o.results.map((set) => ({ sql: o.sql, set, ...(asWritten ? { written: written[i]! } : {}) })),
        ...(o.error ? [{ sql: o.sql, error: o.error }] : []),
      ])
      setResults(next)
      setSkipped(report.skipped)
      const failed = next.findIndex((r) => r.error)
      const lastWithRows = next.findLastIndex((r) => r.set?.columns.length)
      setShown(failed >= 0 ? failed : lastWithRows >= 0 ? lastWithRows : Math.max(next.length - 1, 0))
      setStatus(tab.id, { transaction: report.inTransaction })
      if (report.outcomes.some((o) => !o.error && judge(o.sql, engine).effect === 'schema')) void refreshObjects(profile.id)
      const broken = report.outcomes.at(-1)
      // Filled-in values move everything after them, so then the place is not known.
      if (broken?.error?.position !== undefined && script === target.text) editor.current?.reveal(target.start + broken.start + broken.error.position)
    } catch (error) {
      const failure = errorInfo(error)
      setResults([{ sql: target.text, error: failure }])
      setSkipped(0)
      setShown(0)
      if (failure.code === 'TRANSACTION_LOST') setStatus(tab.id, { transaction: false })
    } finally {
      busy.current = false
      setStartedAt(null)
      setStatus(tab.id, { running: false })
    }
  }
  /** Shows how the server would run a statement, or how it did when `sql` is given. */
  const explain = async (measuredSql?: string): Promise<void> => {
    if (busy.current || !editor.current) return
    if (!profile) return toast('Choose a connection first.', 'bad')
    if (engine === 'redis') return
    if (!isSql(engine)) return toast('Add .explain() after the command to see how the server runs it.')
    const selected = editor.current.selection()?.text ?? statementAt(editor.current.text(), engine, editor.current.cursor())?.sql ?? ''
    const found = splitStatements(measuredSql ?? selected, engine)
    let sql = found[0]?.sql
    if (!sql) return toast('Write a query first.')
    if (found.length > 1) return toast('Select one statement to explain.', 'bad')
    if (/^explain\b/i.test(sql)) return void run(false)
    busy.current = true
    try {
      if (!(await leaveEdits()) || !(await connect(profile.id))) return
      const filled = await withParams(sql, engine)
      if (filled === null) return
      sql = filled
      const server = getState().connected[profile.id]!
      const style = planStyle(server.flavor, server.version)
      setStartedAt(Date.now())
      setStatus(tab.id, { running: true })
      const report = await api.run(profile.id, { tab: tab.id, database: tab.database, script: explainSql(sql, style, measuredSql !== undefined), maxRows: 10_000, manualCommit: manual && isRelational(engine) })
      const outcome = report.outcomes[0]
      const set = outcome?.results.find((r) => r.columns.length)
      setSkipped(0)
      setShown(0)
      setStatus(tab.id, { transaction: report.inTransaction })
      if (outcome?.error) {
        const { position: _position, ...error } = outcome.error
        setResults([{ sql, error }])
      } else if (!set || set.cancelled || hasClipped(set)) {
        setResults([{ sql, error: { message: set?.cancelled ? 'Stopped' : 'The server did not return a plan that can be shown.' } }])
      } else setResults([{ sql, plan: { nodes: readPlan(set.columns.map((c) => c.name), set.rows as (string | null)[][], style), measured: measuredSql !== undefined } }])
    } catch (error) {
      setResults([{ sql, error: errorInfo(error) }])
      setSkipped(0)
      setShown(0)
    } finally {
      busy.current = false
      setStartedAt(null)
      setStatus(tab.id, { running: false })
    }
  }
  const stop = (): void => { if (running && profile) void attempt(() => api.cancel(profile.id, tab.id)) }
  const end = async (action: 'commit' | 'rollback'): Promise<void> => {
    if (!profile || busy.current) return
    busy.current = true
    try {
      await api.endTransaction(profile.id, tab.id, action)
      toast(action === 'commit' ? 'Committed' : 'Rolled back', 'good')
      setStatus(tab.id, { transaction: false })
    } catch (error) {
      const failure = errorInfo(error)
      toast(failure.message, 'bad')
      if (['TRANSACTION_FAILED', 'TRANSACTION_LOST'].includes(failure.code ?? '')) setStatus(tab.id, { transaction: false })
    } finally {
      busy.current = false
    }
  }
  const tidy = (): void => {
    if (engine === 'mongodb' || engine === 'redis') return
    const text = editor.current?.text() ?? ''
    try {
      editor.current?.replace(format(text, { language: ({ mysql: 'mysql', postgres: 'postgresql', sqlite: 'sqlite', mssql: 'transactsql', clickhouse: 'clickhouse' } as const)[engine], keywordCase: 'upper', tabWidth: 2 }))
    } catch {
      toast('This SQL could not be formatted. Check it for a syntax error.', 'bad')
    }
  }
  const save = async (): Promise<void> => {
    const text = editor.current?.text() ?? ''
    const path = await attempt(() => api.saveSql(tab.filePath, `${tab.title.replace(/\.sql$/i, '')}.sql`, text))
    if (path) {
      updateQuery(tab.id, { filePath: path, title: path.split(/[\\/]/).at(-1)! })
      toast('Saved', 'good')
    }
  }
  const saveForLater = async (): Promise<void> => {
    const sql = editor.current?.text() ?? ''
    if (!sql.trim()) return toast('Write a query first.')
    const saved = (await attempt(() => api.savedQueries())) ?? []
    const before = saved.find((q) => q.id === tab.savedId)
    const answer = await ask({ title: 'Save this query', confirm: 'Save', input: { label: 'Name', value: before?.name ?? tab.title }, body: <p className="muted">Find it again under Saved queries, or by searching for its name.</p> })
    if (!answer?.text.trim()) return
    // The same name updates the saved query. A new name makes a second one.
    const id = saved.find((q) => q.name === answer.text.trim())?.id ?? crypto.randomUUID()
    if (await attempt(async () => { await api.saveQuery({ id, name: answer.text, sql, connectionId: tab.connectionId, database: tab.database }); return true })) {
      updateQuery(tab.id, { title: answer.text.trim(), savedId: id })
      toast('Saved', 'good')
    }
  }
  const currentSql = (): string => {
    const at = editor.current
    return at ? (at.selection()?.text ?? statementAt(at.text(), engine, at.cursor())?.sql ?? '').trim() : ''
  }
  const [writing, setWriting] = useState<string | null>(null)
  /** Puts the query that a comment asks for below it. */
  const write = async (): Promise<void> => {
    const at = editor.current
    if (!at || writing) return
    if (!profile) return toast('Choose a connection first.', 'bad')
    if (engine === 'redis') return toast('This works for SQL and MongoDB. Use Ask AI here.')
    const task = commentAt(at.text(), engine, at.cursor())
    if (!task) return toast(`Write what you want in a comment first, such as: ${engine === 'mongodb' ? '//' : '--'} unpaid orders by customer`)
    const comment = at.text().slice(task.from, task.to)
    const id = crypto.randomUUID()
    try {
      if (!(await api.assistant()).ready) { setAsking(true); return toast('Set up Ask AI first.') }
      if (!(await connect(profile.id))) return
      setWriting(id)
      const answer = await api.askAssistant(profile.id, { id, database: tab.database, turns: [{ role: 'user', text: writingQuestion(task.words, task.old) }], sql: task.old, error: '', extra: '', direct: true })
      const query = queryFrom(answer)
      if (!query) return toast(answer.slice(0, 300) || 'There was no query in the answer.', 'bad')
      // The person may have gone on typing in the meantime.
      const text = at.text()
      const from = text.startsWith(comment, task.from) ? task.from : text.indexOf(comment)
      if (from < 0) return toast('The comment is gone, so the query was not put in.')
      const below = from + comment.length
      if (task.old && text.startsWith(task.old, below + 1)) return at.put(query, below + 1, below + 1 + task.old.length)
      at.put('\n', below, below)
      at.put(`${query}${isSql(engine) ? ';' : ''}`, below + 1, below + 1)
    } catch (error) {
      toast(errorInfo(error).message, 'bad')
    } finally {
      setWriting(null)
    }
  }
  const fix = async (error: DbErrorInfo, sql: string): Promise<void> => {
    setAsking(true)
    // The panel is there after the next frame, when it was closed.
    await new Promise(requestAnimationFrame)
    asker.current?.ask('This query failed. Fix it.', { sql, error: [error.message, error.detail, error.hint].filter(Boolean).join('\n') })
  }
  const [faster, setFaster] = useState<{ sql: string; nodes: PlanNode[]; measured: boolean } | null>(null)
  const explainPlan = async (plan: { nodes: PlanNode[]; measured: boolean }, sql: string): Promise<void> => {
    setAsking(true)
    await new Promise(requestAnimationFrame)
    asker.current?.ask('Explain this plan in plain words. What takes the most time, and what would make it faster?', { sql, extra: `Its plan, ${plan.measured ? 'measured by running it' : 'as the server estimates it'}:\n${JSON.stringify(compactPlan(plan.nodes)).slice(0, 60_000)}` })
  }
  /** Puts an answer where the query was that it is about, or after everything else. */
  const useAnswer = (code: string, old: string): void => {
    const at = editor.current
    if (!at) return
    const text = at.text()
    const from = old ? text.indexOf(old) : -1
    if (from >= 0) return at.put(/^\s*;/.test(text.slice(from + old.length)) ? code.replace(/\s*;\s*$/, '') : code, from, from + old.length)
    const last = splitStatements(text, engine).length > 0 ? text.trimEnd() : ''
    if (!last && !text.trim()) return at.put(code, 0, text.length)
    const end = !last || !isSql(engine) || last.endsWith(';') ? '' : /(?:--|#).*$/.test(last) ? '\n;' : ';'
    const start = text.trimEnd().length
    const lead = `${end}\n\n`
    at.put(lead, start, text.length)
    at.put(code, start + lead.length, start + lead.length)
  }
  useCommands({ 'write-query': () => void write(), 'ask-ai': () => setAsking((open) => !open), 'save-query': () => void saveForLater(), run: () => void run(false), explain: () => void explain(), 'run-all': () => void run(true), cancel: stop, format: tidy, 'save-file': () => void save() }, active)

  /** Runs the query of one result again, to show what the server made of the changes. */
  const reload = async (index: number, sql: string, repeated = false): Promise<void> => {
    if (busy.current || !profile) return
    busy.current = true
    setStatus(tab.id, { running: true })
    try {
      const report = await api.run(profile.id, { tab: tab.id, database: tab.database, script: sql, maxRows: getState().settings.maxRows, manualCommit: false, ...(repeated ? { repeated } : {}) })
      const outcome = report.outcomes[0]
      const set = outcome?.results[0]
      setResults((all) => all.map((r, i) => (i !== index ? r : outcome?.error ? { sql, error: outcome.error } : set ? { ...r, sql, set, error: undefined, plan: undefined } : r)))
    } catch (error) {
      toast(errorInfo(error).message, 'bad')
    } finally {
      busy.current = false
      setStatus(tab.id, { running: false })
    }
  }

  const switchConnection = async (id: string): Promise<void> => {
    if (!(await leaveEdits())) return
    if (tab.connectionId) void api.closeTab(tab.connectionId, tab.id).catch(() => {})
    updateQuery(tab.id, { connectionId: id, database: connected[id]?.database ?? '' })
    setResults([])
    void connect(id)
  }
  const drag = (): void => {
    const move = (e: PointerEvent): void => {
      const box = pane.current!.getBoundingClientRect()
      setSplit(Math.max(15, Math.min(85, ((e.clientY - box.top) / box.height) * 100)))
    }
    const up = (): void => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const result = results[shown]
  return (
    <div className="tab-body">
      <div className="toolbar">
        {running
          ? <button className="stop" onClick={stop}><Icon name="stop" />Stop</button>
          : <button className="primary" onClick={() => void run(false)} title={tab.whole ? 'Run the selection, or every statement here' : 'Run the selection, or the statement at the cursor'}><Icon name="play" />{tab.whole ? 'Run all' : 'Run'}</button>}
        {!tab.whole && <button className="quiet" disabled={running} onClick={() => void run(true)}>Run all</button>}
        {isSql(engine) && <button className="quiet" disabled={running} onClick={() => void explain()} title="Show how the server runs this statement">Explain</button>}
        {isSql(engine) && <button className="quiet" onClick={tidy}>Format</button>}
        <button className="quiet" aria-pressed={asking} title={`Get help with a query (${window.bridge.platform === 'darwin' ? '⌘I' : 'Ctrl I'})`} onClick={() => setAsking(!asking)}><Icon name="spark" />Ask AI</button>
        {writing && <button className="quiet" role="status" title="Stop" onClick={() => void api.stopAssistant(writing)}><span className="spinner" />Writing. Stop</button>}
        <button className="quiet" onClick={() => void saveForLater()}><Icon name="saved" />Save query</button>
        <span className="grow" />
        {status?.transaction && (
          <span className="transaction">
            <span>Transaction open</span>
            <button disabled={running} onClick={() => void end('rollback')}>Roll back</button>
            <button className="primary" disabled={running} onClick={() => void end('commit')}>Commit</button>
          </span>
        )}
        {isRelational(engine) && <label className="check" title="Hold changes in a transaction until you commit them">
          <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} />Commit manually
        </label>}
        <select aria-label="Connection" value={tab.connectionId ?? ''} disabled={running || status?.transaction} onChange={(e) => void switchConnection(e.target.value)}>
          <option value="" disabled>Choose a connection</option>
          {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {info && (
          <select aria-label="Database" value={database} disabled={running || status?.transaction} onChange={(e) => updateQuery(tab.id, { database: e.target.value })}>
            {!database && <option value="">No database</option>}
            {info.databases.map((d) => <option key={d}>{d}</option>)}
          </select>
        )}
      </div>
      <div className="with-ask">
      <div className="split" ref={pane}>
        <div style={{ height: `${split}%` }} className="split-top">
          <Editor ref={editor} initial={tab.sql} engine={engine} schema={schema} known={names} offers={aiReady && !writing} fontSize={settings.fontSize} wrap={settings.wrapLines} onChange={(sql) => updateQuery(tab.id, { sql })} />
        </div>
        <div className="splitter" role="separator" aria-orientation="horizontal" onPointerDown={drag} />
        <div className="split-bottom">
          {results.length > 1 && (
            <div className="result-tabs" role="tablist">
              {results.map((r, i) => (
                <button key={i} role="tab" aria-selected={i === shown} data-bad={r.error ? '' : undefined} title={r.sql.slice(0, 300)} onClick={() => setShown(i)}>
                  {i + 1}. {r.error ? 'Error' : r.plan ? 'Plan' : r.set.columns.length ? `${formatCount(r.set.rows.length)} ${r.set.rows.length === 1 ? 'row' : 'rows'}` : `${formatCount(r.set.affected ?? 0)} changed`}
                </button>
              ))}
              {skipped > 0 && <span className="muted">{skipped} not run</span>}
            </div>
          )}
          {running ? <Running since={startedAt} /> : !result ? <div className="empty results-empty"><p>Results appear here.</p><p><Keys keys="Mod Enter" /> runs {tab.whole ? 'everything' : 'the statement at the cursor'}</p><p><Keys keys="Mod I" /> asks AI to write it</p></div>
            : result.error ? <ErrorPanel error={result.error} sql={result.sql} engine={engine} onFix={() => void fix(result.error, result.sql)} />
            : result.plan ? <PlanView plan={result.plan.nodes} measured={result.plan.measured} measure={() => void explain(result.sql)} onAsk={() => void explainPlan(result.plan, result.sql)} onFaster={judge(result.sql, engine).effect === 'read' ? () => setFaster({ sql: result.sql, ...result.plan }) : undefined}
                canMeasure={judge(result.sql, engine).effect === 'read' && !(info && ['table', 'sqlite', 'clickhouse'].includes(planStyle(info.flavor, info.version)))} />
            : <ResultView key={shown} set={result.set} sql={result.sql} written={result.written} tab={tab} engine={engine} chart={chart} setChart={setChart}
                profile={profile} locked={manual || Boolean(status?.transaction)} drafts={drafts.get(result.set) ?? NO_DRAFTS} reload={(repeated) => reload(shown, result.sql, repeated)}
                setDrafts={(next) => setDrafts((all) => { const map = new Map(all); if (countDrafts(next)) map.set(result.set, next); else map.delete(result.set); return map })} />}
        </div>
      </div>
      {faster && profile && <FasterDialog connection={profile.id} database={database} sql={faster.sql} plan={faster.nodes} measured={faster.measured} onUse={(code) => useAnswer(code, faster.sql)} onClose={() => setFaster(null)} />}
      {asking && <AskPanel ref={asker} connection={profile?.id ?? null} database={tab.database} current={currentSql} result={result?.set?.columns.length ? { sql: result.sql, set: result.set } : null} connect={() => (profile ? connect(profile.id) : Promise.resolve(false))} onUse={useAnswer} tables={names.catalog.tables} keys={names.keys} onRun={(code, old) => { useAnswer(code, old); void run(false) }} onClose={() => setAsking(false)} />}
      </div>
    </div>
  )
}

function Running({ since }: { since: number }): ReactElement {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 100)
    return () => clearInterval(timer)
  }, [])
  const ms = Date.now() - since
  return <p className="empty" role="status">{ms > 300 ? `Running, ${(ms / 1000).toFixed(1)} s` : ''}</p>
}

export function ErrorPanel({ error, sql, engine, onFix }: { error: DbErrorInfo; sql?: string; engine?: Engine; onFix?: () => void }): ReactElement {
  return (
    <div className="error-panel" role="alert">
      <h3>{error.message}</h3>
      {error.detail && <p>{error.detail}</p>}
      {error.hint && <p>{error.hint}</p>}
      {error.code && <p className="muted">Code {error.code}</p>}
      {sql && <Sql engine={engine} text={sql.slice(0, 2000)} />}
      {onFix && <p><button onClick={onFix}><Icon name="spark" />Fix with AI</button></p>}
    </div>
  )
}

type Draft = Record<number, string | null>
/** Changed values by row and column of the result as it came from the server. */
interface RowDrafts { edits: Record<number, Draft>; deleted: ReadonlySet<number>; added: Draft[] }
const NO_DRAFTS: RowDrafts = { edits: {}, deleted: new Set(), added: [] }
const countDrafts = (d: RowDrafts): number => d.added.length + d.deleted.size + Object.keys(d.edits).filter((r) => !d.deleted.has(Number(r))).length

interface ResultProps {
  set: ResultSet
  sql: string
  /** The same with its :names, when values were filled in. */
  written: string | undefined
  tab: Tab
  engine: Engine
  profile: ProfileSummary | undefined
  /** An open transaction could hold the same rows, so nothing is edited beside it. */
  locked: boolean
  chart: ChartMemory | null
  setChart: (chart: ChartMemory | null) => void
  drafts: RowDrafts
  setDrafts: (drafts: RowDrafts) => void
  reload: (repeated?: boolean) => Promise<void>
}
interface ChartMemory { columns: string; config: ChartConfig }
const columnsOf = (set: ResultSet): string => JSON.stringify(set.columns.map((c) => c.name))

function ResultView({ set, sql, written, tab, engine, profile, locked, chart, setChart, drafts, setDrafts, reload }: ResultProps): ReactElement {
  const drawn = chart?.columns === columnsOf(set) && set.rows.length > 0 ? chart.config : null
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [inspect, setInspect] = useState(false)
  const [sort, setSort] = useState<{ index: number; descending: boolean } | null>(null)
  const [hiddenColumns, setHiddenColumns] = useState<ReadonlySet<string>>(new Set())
  const exporter = useExport()

  const [summed, setSummed] = useState<number | null>(null)
  const [every, setEvery] = useState<number | null>(null)
  const [pinning, setPinning] = useState(false)
  const [scheduling, setScheduling] = useState(false)
  /** The rows before the last run, when that was a repeated one. */
  const before = useRef<{ set: ResultSet; from: string } | null>(null)
  const place = JSON.stringify([tab.connectionId, tab.database, sql])
  useEffect(() => { setEvery(null); setSummed(null); before.current = null }, [place])
  const [source, setSource] = useState<ResultSource | null>(null)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let current = true
    // The same query again gives rows of the same tables. Any other could have the same column names.
    if (before.current?.from === place && columnsOf(before.current.set) === columnsOf(set)) return
    setSource(null)
    setSelection(null)
    if (!set.columns.length || !profile || profile.readOnly) return
    // Without this the rows can only be read, which needs no message.
    api.resultSource(profile.id, catalogDatabase(profile.id, tab.database), sql, set.columns).then((s) => { if (current) setSource(s) }, () => {})
    return () => { current = false }
  }, [set])

  /** The rows in the order shown, by their place in the result. */
  const order = useMemo(() => {
    const all = set.rows.map((_, i) => i)
    if (!sort) return all
    const numeric = set.columns[sort.index]?.kind === 'number'
    const direction = sort.descending ? -1 : 1
    const text = (v: ResultSet['rows'][number][number]): string => (typeof v === 'string' ? v : v ? v.preview : '')
    return all.toSorted((a, b) => {
      const x = set.rows[a]![sort.index] ?? null
      const y = set.rows[b]![sort.index] ?? null
      // NULL sorts last either way.
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
      const order = numeric ? Number(text(x)) - Number(text(y)) : text(x) < text(y) ? -1 : text(x) > text(y) ? 1 : 0
      return order * direction
    })
  }, [set, sort])
  const rows = useMemo<Cell[][]>(() => order.map((i) => (drafts.edits[i] ? set.rows[i]!.map((cell, c) => { const d = drafts.edits[i]![c]; return d === undefined ? cell : d }) : set.rows[i]!)).concat(drafts.added.map((draft) => set.columns.map((_, c) => draft[c] as Cell))), [order, set, drafts])

  const from = source && 'detail' in source ? source : null
  const why = profile?.readOnly ? 'This connection is read-only' : locked ? 'Commit first. Rows are not edited beside an open transaction' : source && 'why' in source ? source.why : null
  const pending = countDrafts(drafts)
  const history = useUndo(drafts, set, setDrafts)
  const repeats = judge(sql, engine).effect === 'read'
  const shown = useShown()
  useRepeat(every, shown && pending === 0 && !locked && !saving, async () => { before.current = { set, from: place }; await reload(true) })
  /** Rows are matched in the order of the server, and then marked where they are shown. */
  const changed = useMemo(() => {
    if (!before.current || before.current.set === set || every === null) return new Set<string>()
    const cells = changedCells(before.current.set.rows, set.rows)
    const shownAt = new Map(order.map((from, to) => [from, to]))
    return new Set([...cells].map((c) => { const [r, col] = c.split(':'); return `${shownAt.get(Number(r))}:${col}` }))
  }, [set, order, every])
  const summary = useCallback(() => Promise.resolve(summariseRows(rows, summed!, set.columns[summed!]!)), [rows, summed, set])
  /** New rows come after the ones from the server. This is the place among them, or below zero. */
  const newAt = (row: number): number => row - order.length
  const canEdit = (row: number, col: number): boolean => {
    const name = from?.columns[col]
    const target = name ? from!.detail.columns.find((c) => c.name === name) : undefined
    if (!target || target.generated || locked || saving || (newAt(row) < 0 && drafts.deleted.has(order[row]!))) return false
    // The same column twice could be given two values.
    if (from!.columns.indexOf(name!) !== col) return false
    if (engine === 'mysql' && target.kind === 'other') return false
    return newAt(row) >= 0 || !isClipped(set.rows[order[row]!]?.[col])
  }
  const withEdit = (all: RowDrafts, row: number, col: number, value: string | null): RowDrafts => {
    if (newAt(row) >= 0) return { ...all, added: all.added.map((a, i) => (i === newAt(row) ? { ...a, [col]: value } : a)) }
    const at = order[row]!
    const draft = { ...all.edits[at], [col]: value }
    if (set.rows[at]![col] === value) delete draft[col]
    const edits = { ...all.edits, [at]: draft }
    if (!Object.keys(draft).length) delete edits[at]
    return { ...all, edits }
  }
  const edit = (row: number, col: number, value: string | null): void => setDrafts(withEdit(drafts, row, col, value))
  const paste = (at: CellRef, block: (string | null)[][]): void => {
    if (!from) return toast(why ?? 'These rows cannot be edited', 'bad')
    let next = drafts
    let left = 0
    for (const [r, line] of block.entries()) {
      for (const [c, value] of line.entries()) {
        if (at.row + r < rows.length && canEdit(at.row + r, at.col + c)) next = withEdit(next, at.row + r, at.col + c, value ?? (set.columns[at.col + c]!.kind === 'text' ? '' : null))
        else left++
      }
    }
    setDrafts(next)
    if (left) toast(`${left} ${left === 1 ? 'value does' : 'values do'} not fit here and ${left === 1 ? 'was' : 'were'} left out.`)
  }
  const remove = (at: CellRef): void => {
    if (newAt(at.row) >= 0) return setDrafts({ ...drafts, added: drafts.added.filter((_, i) => i !== newAt(at.row)) })
    const box = selection ?? { anchor: at, focus: at }
    const deleted = new Set(drafts.deleted)
    const keep = deleted.has(order[at.row]!)
    for (let r = Math.min(box.anchor.row, box.focus.row); r <= Math.min(order.length - 1, Math.max(box.anchor.row, box.focus.row)); r++) {
      if (keep) deleted.delete(order[r]!)
      else deleted.add(order[r]!)
    }
    setDrafts({ ...drafts, deleted })
  }
  const changes = (): RowChange[] => {
    const { detail, columns } = from!
    const keyOf = (row: number): Record<string, string> => Object.fromEntries(detail.rowKey.map((name) => {
      const cell = set.rows[row]![columns.indexOf(name)]
      if (typeof cell !== 'string') throw new Error(`Row ${row + 1} has no usable value in ${name}.`)
      return [name, cell]
    }))
    const named = (draft: Draft): Record<string, string | null> => Object.fromEntries(Object.entries(draft).map(([c, value]) => [columns[Number(c)]!, value]))
    return [
      ...[...drafts.deleted].map((r): RowChange => ({ type: 'delete', key: keyOf(r) })),
      ...Object.entries(drafts.edits).filter(([r]) => !drafts.deleted.has(Number(r))).map(([r, draft]): RowChange => ({
        type: 'update', key: keyOf(Number(r)),
        set: named(draft),
        before: Object.fromEntries(Object.keys(draft).map((c) => [columns[Number(c)]!, set.rows[Number(r)]![Number(c)]!])),
      })),
      ...drafts.added.map((draft): RowChange => ({ type: 'insert', values: named(draft) })),
    ]
  }
  const save = async (): Promise<void> => {
    if (!from || !profile || !pending || saving) return
    // A connection of its own, so that nothing the query left behind is touched.
    const slot = `${tab.id}:edit`
    const place = catalogDatabase(profile.id, tab.database) || (engine === 'mysql' ? from.detail.schema : '')
    const done = async (work: Promise<boolean>): Promise<boolean> => {
      if (!(await work)) return false
      void api.closeTab(profile.id, slot).catch(() => {})
      return true
    }
    const undo = async (): Promise<void> => {
      if (await done(putRowsBack(profile, slot, place, from.detail, setSaving))) await reload()
    }
    if (!(await done(saveRows(profile, slot, place, from.detail, changes, setSaving, () => void undo())))) return
    setDrafts(NO_DRAFTS)
    before.current = null
    await reload()
  }

  const exportAs = async (format: ExportFormat): Promise<void> => {
    const complete = !set.truncated && !hasClipped(set)
    if (complete || judge(sql, engine).effect !== 'read') {
      if (format === 'xlsx') {
        const saved = await attempt(() => api.saveSheet('result', set.columns, rows))
        if (saved) toast(`Saved ${formatCount(saved.rows)} ${saved.rows === 1 ? 'row' : 'rows'}${complete ? '' : ', only the ones shown, because this statement cannot be run again safely'}${saved.note ? `. ${saved.note}.` : ''}`, 'good')
        return
      }
      if (!complete) toast('Only the rows shown are exported, because this statement cannot be run again safely.')
      const out = formatter(format, engine, null)
      const path = await attempt(() => api.saveText(`result.${extensionOf(format)}`, out.open(set.columns) + out.rows(rows) + out.close()))
      if (path) toast(`Saved ${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`, 'good')
      return
    }
    await exporter.start(tab.connectionId!, tab.database, { format, source: { sql }, suggestedName: 'result' })
  }

  const focus = selection?.focus
  const column = focus && set.columns[focus.col]
  if (!set.columns.length) {
    return (
      <div className="message-panel">
        <h3>{set.cancelled ? 'Stopped' : set.affected === null ? 'Done' : `${formatCount(set.affected)} ${set.affected === 1 ? 'row' : 'rows'} changed`}</h3>
        <p className="muted">{formatDuration(set.durationMs)}{set.insertId ? `. New id ${set.insertId}` : ''}</p>
        {set.notices.map((n, i) => <p key={i} className="notice">{n}</p>)}
      </div>
    )
  }
  return (
    <>
      {drawn ? <ChartView set={set} config={drawn} onChange={(config) => setChart({ columns: columnsOf(set), config })} /> : <div className="with-inspector">
        <Grid engine={engine} columns={set.columns} rows={rows} selection={selection} onSelect={setSelection}
          {...(from ? { table: { schema: from.detail.schema, name: from.detail.name } } : {})}
          editing={{
            canEdit, onEdit: edit, onPaste: paste, onUndo: history.undo, onRedo: history.redo, optionsOf: (c) => optionsOf(set.columns[c]!.type), isDirty: (r, c) => (newAt(r) < 0 ? drafts.edits[order[r]!] : drafts.added[newAt(r)])?.[c] !== undefined, rowState: (r) => (newAt(r) >= 0 ? 'new' : drafts.deleted.has(order[r]!) ? 'deleted' : null),
          }}
          menu={(at) => (!from || locked ? [] : [
            { label: 'Set to NULL', disabled: !canEdit(at.row, at.col) || !from.detail.columns.find((c) => c.name === from.columns[at.col])?.nullable, run: () => edit(at.row, at.col, null) },
            { label: newAt(at.row) >= 0 ? 'Remove new row' : drafts.deleted.has(order[at.row]!) ? 'Keep row' : 'Delete row', danger: !drafts.deleted.has(order[at.row]!), run: () => remove(at) }, 'line',
          ])}
          hidden={hiddenColumns} onHide={setHiddenColumns} onSummary={setSummed} changed={changed}
          setSort={(next) => { setSelection(null); setSort(next && { index: set.columns.findIndex((c) => c.name === next.column), descending: next.descending }) }}
          sort={sort ? { column: set.columns[sort.index]!.name, descending: sort.descending } : null}
          onSort={(name) => {
            const index = set.columns.findIndex((c) => c.name === name)
            setSelection(null)
            setSort((s) => (s?.index !== index ? { index, descending: false } : s.descending ? null : { index, descending: true }))
          }} />
        {summed !== null && set.columns[summed] && <ColumnPanel column={set.columns[summed]} load={summary} of={set.truncated ? ' shown. The query has more' : ''} onClose={() => setSummed(null)} />}
        {inspect && !(column && focus) && <NothingPicked onClose={() => setInspect(false)} />}
        {inspect && column && focus && <Inspector columns={set.columns} row={rows[focus.row]} col={focus.col} onPick={(col) => setSelection({ anchor: { row: focus.row, col }, focus: { row: focus.row, col } })} onClose={() => setInspect(false)} canEdit={(col) => canEdit(focus.row, col)} onChange={(col, value) => edit(focus.row, col, value)} />}
      </div>}
      {scheduling && profile && <ScheduleDialog schedule={newSchedule({ name: /^Query \d+$/.test(tab.title) ? '' : tab.title, connectionId: profile.id, database: tab.database, sql })} onClose={() => setScheduling(false)} />}
      {pinning && profile && <PinDialog set={set} sql={sql} written={written} engine={engine} connectionId={profile.id} database={tab.database} title={/^Query \d+$/.test(tab.title) ? '' : tab.title} chart={drawn} onClose={() => setPinning(false)} />}
      {pending > 0 && (
        <div className="savebar" role="status">
          <span>{pending} unsaved</span>
          <button onClick={() => setDrafts(NO_DRAFTS)} disabled={saving}>Discard</button>
          <button className="primary" onClick={() => void save()} disabled={saving || !from || locked}>{saving ? 'Saving' : 'Review and save'}</button>
        </div>
      )}
      <div className="statusbar">
        <span>{formatCount(set.rows.length)} {set.rows.length === 1 ? 'row' : 'rows'}</span>
        <span className="muted">{formatDuration(set.durationMs)}</span>
        {set.truncated && <span className="warn hint" title="Export to get every row">Stopped at the row limit. Export to get every row.</span>}
        {set.cancelled && <span className="warn">Stopped early</span>}
        {set.notices.length > 0 && <span className="notice" title={set.notices.join('\n')}>{set.notices[0]}</span>}
        {!drawn && from && !locked && <button className="quiet" disabled={saving} onClick={() => { setDrafts({ ...drafts, added: [...drafts.added, {}] }); const at = { row: rows.length, col: 0 }; setSelection({ anchor: at, focus: at }) }}><Icon name="plus" />Add row</button>}
        {!drawn && hiddenColumns.size > 0 && <button className="link" onClick={() => setHiddenColumns(new Set())}>Show {hiddenColumns.size} hidden</button>}
        {!drawn && <SelectionSummary hidden={hiddenColumns} columns={set.columns} rows={rows} selection={selection} />}
        {!drawn && !pending && !isBlock(selection) && (from && !locked ? <span className="hint">Double-click to edit {from.detail.name}</span> : why && <span className="hint" title={why}><Icon name="lock" size={12} /> {why}</span>)}
        <span className="grow" />
        {repeats && !locked && <RepeatButton every={every} setEvery={setEvery} waits={pending > 0 ? 'Waits until your changes are saved' : null} title="Run this query again every few seconds, and mark what changed" />}
        <ExportStatus rows={exporter.running} stop={exporter.stop} />
        <ExportMenu engine={engine} onPick={(f) => void exportAs(f)} disabled={exporter.running !== null} />
        {repeats && !locked && profile && <button className="quiet" title="Put this on a dashboard" onClick={() => setPinning(true)}><Icon name="dashboards" />Pin</button>}
        {repeats && !locked && profile && <button className="icon-button" aria-label="Run on a schedule" title="Run this on a schedule" onClick={() => setScheduling(true)}><Icon name="schedule" /></button>}
        <button className="quiet" aria-pressed={drawn !== null} disabled={!set.rows.length} onClick={() => setChart(drawn ? null : { columns: columnsOf(set), config: suggestChart(set.columns, set.rows) })}><Icon name="chart" />Chart</button>
        {!drawn && <button className="quiet" aria-pressed={inspect} onClick={() => setInspect(!inspect)}><Icon name="panel" />Value</button>}
      </div>
    </>
  )
}
