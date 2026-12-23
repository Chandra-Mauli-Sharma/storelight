import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { format } from 'sql-formatter'
import { suggestChart, type ChartConfig } from '../../shared/chart'
import { formatter } from '../../shared/export'
import { explainSql, planStyle, readPlan, type PlanNode } from '../../shared/plan'
import { judge, splitStatements, statementAt } from '../../shared/sql'
import type { DbErrorInfo, Engine, ExportFormat, ResultSet, RunReport } from '../../shared/types'
import { confirmRun, connect, formatCount, formatDuration, hasClipped } from './actions'
import { ChartView } from './ChartView'
import { useCommands } from './commands'
import { ask } from './dialogs'
import { Editor, type EditorHandle } from './Editor'
import { ExportMenu, ExportStatus, useExport } from './ExportMenu'
import { Grid, Inspector, type CellRef } from './Grid'
import { Icon } from './icons'
import { PlanView } from './PlanView'
import { withParams } from './params'
import { api, errorInfo } from './request'
import { attempt, catalogDatabase, getState, objectsKey, refreshObjects, setStatus, toast, updateQuery, useApp, type QueryTab as Tab } from './state'

type Result =
  | { sql: string; set: ResultSet; error?: undefined; plan?: undefined }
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
  const [results, setResults] = useState<Result[]>([])
  const [skipped, setSkipped] = useState(0)
  const [shown, setShown] = useState(0)
  const [manual, setManual] = useState(false)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [split, setSplit] = useState(45)
  const pane = useRef<HTMLDivElement>(null)
  const busy = useRef(false)
  const running = startedAt !== null
  /** The chart stays when a query runs again and returns the same columns. */
  const [chart, setChart] = useState<ChartMemory | null>(null)

  const database = tab.database || info?.database || ''
  // A new or changed table in the sidebar is worth completing too.
  const known = useApp((s) => (tab.connectionId ? s.objects[objectsKey(tab.connectionId, database, engine === 'postgres' ? 'public' : database)] : undefined))
  useEffect(() => {
    if (!info || !tab.connectionId) return
    let stale = false
    const id = tab.connectionId
    const names = engine !== 'postgres' ? (database ? [database] : []) : info.schemas.filter((s) => !['pg_catalog', 'information_schema'].includes(s)).slice(0, 5)
    void Promise.all(names.map((name) => api.columns(id, catalogDatabase(id, database), name).then((c) => [name, c] as const)))
      .then((all) => {
        if (stale) return
        const merged: Record<string, string[]> = {}
        // Later names win, so go backwards: the server lists the main schema first.
        for (const [name, columns] of all.toReversed()) {
          for (const [table, list] of Object.entries(columns)) {
            merged[table] = list
            if (name !== 'public' && engine === 'postgres') merged[`${name}.${table}`] = list
          }
        }
        setSchema(merged)
      })
      .catch(() => {}) // Completion is a convenience, so a failure is not worth a message.
    return () => { stale = true }
  }, [info, tab.connectionId, database, engine, known])

  const run = async (all: boolean): Promise<void> => {
    if (busy.current || !editor.current) return
    if (!profile) return toast('Choose a connection first.', 'bad')
    const text = editor.current.text()
    const selection = editor.current.selection()
    const statement = all ? null : statementAt(text, engine, editor.current.cursor())
    const target = selection && !all ? selection : all ? { text, start: 0 } : statement && { text: statement.sql, start: statement.start }
    if (!target?.text.trim()) return
    busy.current = true
    try {
      if (!(await connect(profile.id))) return
      const script = await withParams(target.text, engine)
      if (script === null || !(await confirmRun(script, profile))) return
      setStartedAt(Date.now())
      setStatus(tab.id, { running: true })
      const report: RunReport = await api.run(profile.id, {
        tab: tab.id, database: tab.database, script, maxRows: getState().settings.maxRows, manualCommit: manual,
      })
      const next = report.outcomes.flatMap((o): Result[] => [
        ...o.results.map((set) => ({ sql: o.sql, set })),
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
    const selected = editor.current.selection()?.text ?? statementAt(editor.current.text(), engine, editor.current.cursor())?.sql ?? ''
    const found = splitStatements(measuredSql ?? selected, engine)
    let sql = found[0]?.sql
    if (!sql) return toast('Write a query first.')
    if (found.length > 1) return toast('Select one statement to explain.', 'bad')
    if (/^explain\b/i.test(sql)) return void run(false)
    busy.current = true
    try {
      if (!(await connect(profile.id))) return
      const filled = await withParams(sql, engine)
      if (filled === null) return
      sql = filled
      const server = getState().connected[profile.id]!
      const style = planStyle(server.flavor, server.version)
      setStartedAt(Date.now())
      setStatus(tab.id, { running: true })
      const report = await api.run(profile.id, { tab: tab.id, database: tab.database, script: explainSql(sql, style, measuredSql !== undefined), maxRows: 10_000, manualCommit: manual })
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
    const text = editor.current?.text() ?? ''
    try {
      editor.current?.replace(format(text, { language: ({ mysql: 'mysql', postgres: 'postgresql', sqlite: 'sqlite' } as const)[engine], keywordCase: 'upper', tabWidth: 2 }))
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
  useCommands({ 'save-query': () => void saveForLater(), run: () => void run(false), explain: () => void explain(), 'run-all': () => void run(true), cancel: stop, format: tidy, 'save-file': () => void save() }, active)

  const switchConnection = (id: string): void => {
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
          : <button className="primary" onClick={() => void run(false)} title="Run the selection, or the statement at the cursor"><Icon name="play" />Run</button>}
        <button className="quiet" disabled={running} onClick={() => void run(true)}>Run all</button>
        <button className="quiet" disabled={running} onClick={() => void explain()} title="Show how the server runs this statement">Explain</button>
        <button className="quiet" onClick={tidy}>Format</button>
        <button className="quiet" onClick={() => void saveForLater()}><Icon name="saved" />Save query</button>
        <span className="grow" />
        {status?.transaction && (
          <span className="transaction">
            <span>Transaction open</span>
            <button disabled={running} onClick={() => void end('rollback')}>Roll back</button>
            <button className="primary" disabled={running} onClick={() => void end('commit')}>Commit</button>
          </span>
        )}
        <label className="check" title="Hold changes in a transaction until you commit them">
          <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} />Commit manually
        </label>
        <select aria-label="Connection" value={tab.connectionId ?? ''} disabled={running || status?.transaction} onChange={(e) => switchConnection(e.target.value)}>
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
      <div className="split" ref={pane}>
        <div style={{ height: `${split}%` }} className="split-top">
          <Editor ref={editor} initial={tab.sql} engine={engine} schema={schema} fontSize={settings.fontSize} onChange={(sql) => updateQuery(tab.id, { sql })} />
        </div>
        <div className="splitter" role="separator" aria-orientation="horizontal" onPointerDown={drag} />
        <div className="split-bottom">
          {results.length > 1 && (
            <div className="result-tabs" role="tablist">
              {results.map((r, i) => (
                <button key={i} role="tab" aria-selected={i === shown} data-bad={r.error ? '' : undefined} title={r.sql.slice(0, 300)} onClick={() => setShown(i)}>
                  {i + 1}. {r.error ? 'Error' : r.plan ? 'Plan' : r.set.columns.length ? `${formatCount(r.set.rows.length)} rows` : `${formatCount(r.set.affected ?? 0)} changed`}
                </button>
              ))}
              {skipped > 0 && <span className="muted">{skipped} not run</span>}
            </div>
          )}
          {running ? <Running since={startedAt} /> : !result ? <p className="empty">Results appear here.</p>
            : result.error ? <ErrorPanel error={result.error} sql={result.sql} />
            : result.plan ? <PlanView plan={result.plan.nodes} measured={result.plan.measured} measure={() => void explain(result.sql)}
                canMeasure={judge(result.sql, engine).effect === 'read' && !(info && ['table', 'sqlite'].includes(planStyle(info.flavor, info.version)))} />
            : <ResultView key={shown} set={result.set} sql={result.sql} tab={tab} engine={engine} chart={chart} setChart={setChart} />}
        </div>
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

export function ErrorPanel({ error, sql }: { error: DbErrorInfo; sql?: string }): ReactElement {
  return (
    <div className="error-panel" role="alert">
      <h3>{error.message}</h3>
      {error.detail && <p>{error.detail}</p>}
      {error.hint && <p>{error.hint}</p>}
      {error.code && <p className="muted">Code {error.code}</p>}
      {sql && <code className="block">{sql.slice(0, 2000)}</code>}
    </div>
  )
}

interface ChartMemory { columns: string; config: ChartConfig }
const columnsOf = (set: ResultSet): string => JSON.stringify(set.columns.map((c) => c.name))

function ResultView({ set, sql, tab, engine, chart, setChart }: { set: ResultSet; sql: string; tab: Tab; engine: Engine; chart: ChartMemory | null; setChart: (chart: ChartMemory | null) => void }): ReactElement {
  const drawn = chart?.columns === columnsOf(set) && set.rows.length > 0 ? chart.config : null
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [inspect, setInspect] = useState(false)
  const [sort, setSort] = useState<{ index: number; descending: boolean } | null>(null)
  const exporter = useExport()

  const rows = useMemo(() => {
    if (!sort) return set.rows
    const numeric = set.columns[sort.index]?.kind === 'number'
    const direction = sort.descending ? -1 : 1
    const text = (v: ResultSet['rows'][number][number]): string => (typeof v === 'string' ? v : v ? v.preview : '')
    return set.rows.toSorted((a, b) => {
      const x = a[sort.index] ?? null
      const y = b[sort.index] ?? null
      // NULL sorts last either way.
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1
      const order = numeric ? Number(text(x)) - Number(text(y)) : text(x) < text(y) ? -1 : text(x) > text(y) ? 1 : 0
      return order * direction
    })
  }, [set, sort])

  const exportAs = async (format: ExportFormat): Promise<void> => {
    const complete = !set.truncated && !hasClipped(set)
    if (complete || judge(sql, engine).effect !== 'read') {
      if (!complete) toast('Only the rows shown are exported, because this statement cannot be run again safely.')
      const out = formatter(format, engine, null)
      const path = await attempt(() => api.saveText(`result.${format}`, out.open(set.columns) + out.rows(rows) + out.close()))
      if (path) toast(`Saved ${formatCount(rows.length)} rows`, 'good')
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
          sort={sort ? { column: set.columns[sort.index]!.name, descending: sort.descending } : null}
          onSort={(name) => {
            const index = set.columns.findIndex((c) => c.name === name)
            setSelection(null)
            setSort((s) => (s?.index !== index ? { index, descending: false } : s.descending ? null : { index, descending: true }))
          }} />
        {inspect && column && focus && <Inspector column={column} cell={rows[focus.row]?.[focus.col]} onClose={() => setInspect(false)} />}
      </div>}
      <div className="statusbar">
        <span>{formatCount(set.rows.length)} {set.rows.length === 1 ? 'row' : 'rows'}</span>
        <span className="muted">{formatDuration(set.durationMs)}</span>
        {set.truncated && <span className="warn">Stopped at the row limit. Export to get every row.</span>}
        {set.cancelled && <span className="warn">Stopped early</span>}
        {set.notices.length > 0 && <span className="notice" title={set.notices.join('\n')}>{set.notices[0]}</span>}
        <span className="grow" />
        <ExportStatus rows={exporter.running} stop={exporter.stop} />
        <ExportMenu onPick={(f) => void exportAs(f)} disabled={exporter.running !== null} />
        <button className="quiet" aria-pressed={drawn !== null} disabled={!set.rows.length} onClick={() => setChart(drawn ? null : { columns: columnsOf(set), config: suggestChart(set.columns, set.rows) })}><Icon name="chart" />Chart</button>
        {!drawn && <button className="quiet" aria-pressed={inspect} onClick={() => setInspect(!inspect)}><Icon name="panel" />Value</button>}
      </div>
    </>
  )
}
