import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { format } from 'sql-formatter'
import { suggestChart, type ChartConfig } from '../../shared/chart'
import { extensionOf, formatter } from '../../shared/export'
import { compactPlan, explainSql, planStyle, readPlan, type PlanNode } from '../../shared/plan'
import type { SheetPlace } from '../../shared/sheets'
import { judge, splitStatements, statementAt, asScript, tokenize } from '../../shared/sql'
import { hasTransactions, isClipped, isRelational, isSql, type Cell, type DbErrorInfo, type Engine, type ExportFormat, type ProfileSummary, type ResultSet, type ResultSource, type RowChange, type RunReport, type StatementUndo } from '../../shared/types'
import { canRehearse, confirmRun, connect, formatCount, formatDuration, hasClipped } from './actions'
import { AskPanel, type AskHandle } from './AskPanel'
import type { Built } from '../../shared/build'
import { BuildDialog } from './BuildDialog'
import { ChartView } from './ChartView'
import { useCommands } from './commands'
import { PluginMenu, runTool, type PluginTool } from './plugins'
import { ask } from './dialogs'
import { Editor, type EditorHandle } from './Editor'
import { CombineDialog } from './CombineDialog'
import { ExportMenu, ExportStatus, useExport } from './ExportMenu'
import { SheetDialog } from './SheetDialog'
import { copyValues, CopyMenu } from './copying'
import { LookButton, OtherLook, useTall, type Look } from './Looks'
import { Grid, Inspector, wholeValue, NothingPicked, type CellRef, isBlock, SelectionSummary } from './Grid'
import { Sql } from './Sql'
import { useKnown } from './known'
import { useUndo } from './undo'
import { PinDialog } from './Dashboards'
import { newSchedule, ScheduleDialog } from './Schedules'
import { ColumnPanel } from './ColumnPanel'
import { RepeatButton, useRepeat } from './Repeat'
import { summariseRows } from '../../shared/columnSummary'
import { changedCells } from '../../shared/watch'
import { commentAt, queryFrom, writingQuestion } from '../../shared/assistant'
import { optionsOf } from '../../shared/options'
import { arrange, moved } from '../../shared/columnLayout'
import { ColumnsDialog, useColumns } from './columns'
import { columnsOfTables, unknownNames } from '../../shared/names'
import { fromLog } from '../../shared/fromLog'
import { KeysFor, titled } from './shortcuts'
import { Icon } from './icons'
import { FasterDialog } from './FasterDialog'
import { canTrace, LineageDialog } from './LineageDialog'
import { ReviewDialog } from './ReviewDialog'
import { PlanView } from './PlanView'
import { GraphView } from './GraphView'
import { readGraph } from '../../shared/graph'
import { MapView } from './MapView'
import { PivotView } from './PivotView'
import { ResultCompare, type OtherResult } from './ResultCompare'
import { ContextMenu } from './menu'
import { TranslateDialog } from './TranslateDialog'
import { RaceDialog, type Side } from './RaceDialog'
import { WhyChange } from './WhyChange'
import { pointsOf } from '../../shared/whyChange'
import { DIALECT_NAMES, translates, type Dialect } from '../../shared/translate'
import { suggestMap, type MapConfig } from '../../shared/geo'
import { suggestPivot, type PivotConfig } from '../../shared/pivot'
import { withParams } from './params'
import { useShown } from './shown'
import { api, errorInfo } from './request'
import { mustAsk } from './team'
import { madeUp, useVeil, useVeiledSet } from './veil'
import { keepUndo, putRowsBack, saveRows, undoStatement, useCanUndo } from './saveRows'
import { attempt, catalogDatabase, getState, openTable, refreshObjects, setState, setStatus, toast, updateQuery, useApp, type QueryTab as Tab } from './state'

type Result =
  | { sql: string; /** With its :names, when values were filled in. */ written?: string; set: ResultSet; undo?: StatementUndo; error?: undefined; plan?: undefined }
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
  // A line from the log of an app is offered as a query that can run.
  const logged = useMemo(() => fromLog(tab.sql, engine), [tab.sql, engine])
  const [results, setResults] = useState<Result[]>([])
  const [skipped, setSkipped] = useState(0)
  /** What did not run after a statement that failed, when it can still run. */
  const [rest, setRest] = useState<string | null>(null)
  const [shown, setShown] = useState(0)
  const [manual, setManual] = useState(false)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [split, setSplit] = useState(45)
  const pane = useRef<HTMLDivElement>(null)
  const [racing, setRacing] = useState<[Side, Side] | null>(null)
  const [translating, setTranslating] = useState<{ sql: string; from: Dialect; to: string | null } | null>(null)
  const [asking, setAsking] = useState(tab.question !== undefined)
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
  /** The last results with rows, newest first, to compare a later one with. */
  const [earlier, setEarlier] = useState<OtherResult[]>([])
  const ranAt = useRef('')
  const clock = (): string => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const keep = (gone: Result[]): void => {
    const more = gone.flatMap((r) => (r.set?.columns.length && r.set.rows.length * r.set.columns.length <= MOST_KEPT ? [{ label: `${ranAt.current}, ${formatCount(r.set.rows.length)} ${r.set.rows.length === 1 ? 'row' : 'rows'} on ${profile?.name ?? ''}: ${cutSql(r.sql)}`, set: r.set }] : []))
    if (more.length) setEarlier((all) => [...more.reverse(), ...all].slice(0, 5))
  }
  /** The chart stays when a query runs again and returns the same columns. */
  const [chart, setChart] = useState<ChartMemory | null>(null)

  const database = tab.database || info?.database || ''
  const { schema, names } = useKnown(tab.connectionId, tab.database, engine)

  const resultsOf = (report: RunReport, written: string[]): Result[] => {
    for (const o of report.outcomes) if (o.undo) keepUndo(profile!.id, catalogDatabase(profile!.id, tab.database), o.undo)
    return report.outcomes.flatMap((o, i): Result[] => [
      ...o.results.map((set, at) => ({ sql: o.sql, set, ...(o.undo && at === o.results.length - 1 ? { undo: o.undo } : {}), ...(written[i] === undefined ? {} : { written: written[i] }) })),
      ...(o.error ? [{ sql: o.sql, error: o.error }] : []),
    ])
  }
  /** Runs what is left of a script after an error, and does not stop at the next one. The person has said yes to the whole script before. */
  const goOn = async (script: string): Promise<void> => {
    if (busy.current || !profile) return
    busy.current = true
    try {
      if (!(await leaveEdits()) || !(await connect(profile.id))) return
      setStartedAt(Date.now())
      setStatus(tab.id, { running: true })
      const report = await api.run(profile.id, { tab: tab.id, database: tab.database, script, maxRows: getState().settings.maxRows, manualCommit: false, goOn: true })
      const failed = report.outcomes.filter((o) => o.error).length
      setResults([...results, ...resultsOf(report, [])])
      setSkipped(report.skipped)
      setRest(null)
      setStatus(tab.id, { transaction: report.inTransaction })
      if (report.outcomes.some((o) => !o.error && judge(o.sql, engine).effect === 'schema')) void refreshObjects(profile.id)
      toast(`${formatCount(report.outcomes.length - failed)} more ran${failed ? `, and ${formatCount(failed)} failed` : ''}`, failed ? 'bad' : 'good')
    } catch (error) {
      toast(errorInfo(error).message, 'bad')
    } finally {
      busy.current = false
      setStartedAt(null)
      setStatus(tab.id, { running: false })
    }
  }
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
    editor.current.quiet()
    busy.current = true
    try {
      if (!(await leaveEdits()) || !(await connect(profile.id))) return
      const script = await withParams(target.text, engine)
      if (script === null || !(await confirmRun(script, profile, tab.database))) return
      setStartedAt(Date.now())
      setStatus(tab.id, { running: true })
      const report: RunReport = await api.run(profile.id, {
        tab: tab.id, database: tab.database, script, maxRows: getState().settings.maxRows, manualCommit: manual && hasTransactions(engine),
      })
      // The statements as they were written, with their names, when values were filled in.
      const written = script === target.text ? [] : splitStatements(target.text, engine).map((s) => s.sql)
      const asWritten = written.length === report.outcomes.length + report.skipped
      const next = resultsOf(report, asWritten ? written : [])
      keep(results)
      ranAt.current = clock()
      setResults(next)
      setSkipped(report.skipped)
      // The rest of a file that sets its own delimiter would not be read the same way without its start.
      setRest(report.skipped && report.outcomes.at(-1)?.error && !report.inTransaction && !/^\s*delimiter\b/im.test(script) ? script.slice(splitStatements(script, engine)[report.outcomes.length]?.start ?? script.length) : null)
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
      setRest(null)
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
    if (engine === 'elastic') return toast('Add "profile": true to the body of a search to see how the server runs it.')
    if (engine === 'cosmos') return toast('Azure Cosmos DB does not show how it runs a query. One is fast and cheap when it names the partition key of the container.')
    if (engine === 'dynamo') return toast('DynamoDB does not show how it runs a query. One is fast and cheap when it names the partition key of the table or of an index.')
    if (engine === 'firestore') return toast('Every query of Firestore uses an index, and it costs and takes as much as the documents it returns.')
    if (engine === 'kafka') return toast('A query is fast when it names a time, a partition or offsets, because Kafka reads every message in between.')
    if (engine === 'qdrant') return toast('The time of a request says how fast it is. A filter is fast when each field in it has an index.')
    if (engine === 'couch') return toast('Send the same body to _explain in place of _find to see which index CouchDB uses.')
    if (engine === 'influx') return toast('Write EXPLAIN before the query to see how InfluxDB runs it.')
    if (engine === 'cassandra') return toast('Cassandra does not show how it runs a query. One is fast when it names the whole partition key.')
    if (!isSql(engine) && engine !== 'neo4j') return toast('Add .explain() after the command to see how the server runs it.')
    const selected = editor.current.selection()?.text ?? statementAt(editor.current.text(), engine, editor.current.cursor())?.sql ?? ''
    const found = splitStatements(measuredSql ?? selected, engine)
    let sql = found[0]?.sql
    if (!sql) return toast('Write a query first.')
    if (found.length > 1) return toast('Select one statement to explain.', 'bad')
    if (/^(?:explain|profile)\b/i.test(sql)) return void run(false)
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
    if (!isSql(engine)) return
    const text = editor.current?.text() ?? ''
    try {
      editor.current?.replace(format(text, { language: ({ mysql: 'mysql', postgres: 'postgresql', sqlite: 'sqlite', mssql: 'transactsql', clickhouse: 'clickhouse', duckdb: 'duckdb', oracle: 'plsql', bigquery: 'bigquery', snowflake: 'snowflake', trino: 'trino', spanner: 'bigquery', redshift: 'redshift', databricks: 'spark', hana: 'plsql', db2: 'db2' } as const)[engine], keywordCase: 'upper', tabWidth: 2 }))
    } catch {
      toast('This SQL could not be formatted. Check it for a syntax error.', 'bad')
    }
  }
  const changeWith = async (tool: PluginTool): Promise<void> => {
    const at = editor.current
    if (!at) return
    const [picked, before] = [at.selection(), at.text()]
    const sql = picked?.text ?? before
    const next = await runTool(tool, { sql, engine, database })
    if (editor.current !== at || at.text() !== before) return toast('The text changed in the meantime, so nothing was replaced.')
    const start = picked?.start ?? 0
    at.put(next, start, start + sql.length)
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
    const same = saved.find((q) => q.name === answer.text.trim())
    const id = same?.id ?? crypto.randomUUID()
    if (same?.shared && same.id === tab.savedId && tab.savedText !== undefined && same.sql.trim() !== tab.savedText.trim() && !(await ask({
      title: `Replace the newer ${same.name}?`, confirm: 'Replace', danger: true, body: <p>Someone changed this query in the shared folder after you opened it. To keep both, cancel and save yours under another name.</p>,
    }))) return
    if (await attempt(async () => { await api.saveQuery({ id, name: answer.text, sql, connectionId: tab.connectionId, database: tab.database, ...(same?.shared ? { shared: same.shared } : {}) }); return true })) {
      updateQuery(tab.id, { title: answer.text.trim(), savedId: id, savedText: sql })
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
    if (engine === 'redis') return toast('This does not work for Redis. Use Ask AI here.')
    const task = commentAt(at.text(), engine, at.cursor())
    if (!task) return toast(`Write what you want in a comment first, such as: ${engine === 'mongodb' || engine === 'firestore' ? '//' : engine === 'elastic' || engine === 'couch' || engine === 'qdrant' ? '#' : '--'} unpaid orders by customer`)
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
      at.put(`${query}${isSql(engine) || engine === 'cassandra' || engine === 'dynamo' || engine === 'cosmos' || engine === 'influx' || engine === 'neo4j' ? ';' : ''}`, below + 1, below + 1)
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
  /** Names in a failed statement that the database does not have, and that look much like one it has. */
  const meant = (sql: string): Meant[] => {
    const out: Meant[] = []
    for (const { from, to, instead } of engine ? unknownNames(sql, engine, names.catalog) : []) {
      if (instead === undefined) continue
      const was = sql.slice(from, to)
      const same = out.find((m) => m.was === was && m.instead === instead)
      if (same) same.places.push(from)
      else out.push({ was, instead, places: [from] })
    }
    // The name of a table stands before its columns too.
    if (out.length) tokenize(sql, engine).forEach((t, i, all) => {
      const m = all[i + 1]?.text === '.' && all[i - 1]?.text !== '.' && out.find((o) => o.was === t.text)
      if (m && !m.places.includes(t.start)) m.places.push(t.start)
    })
    for (const m of out) m.places.sort((a, b) => a - b)
    return out
  }
  /** What to do about it: the columns there are, when the server does not know one and none has a name like it, or how to choose a database. */
  const columnsFor = (error: DbErrorInfo, sql: string): string => {
    if (error.code === 'ER_NO_DB_ERROR') return 'Choose the database at the top right, or write its name before the table, as in shop.orders.'
    if (!engine || !isSql(engine) || !/column|unknown identifier|invalid identifier/i.test(error.message) || meant(sql).length) return ''
    return columnsOfTables(sql, engine, names.catalog).slice(0, 3).map(({ table, columns }) => `${table} has ${columns.slice(0, 30).join(', ')}${columns.length > 30 ? ` and ${columns.length - 30} more` : ''}.`).join(' ')
  }
  const mean = async (sql: string, { was, instead, places }: Meant): Promise<void> => {
    const text = editor.current?.text() ?? ''
    // The statement at the cursor is the one that ran, unless the cursor moved since.
    const cursor = editor.current?.cursor() ?? 0
    const at = text.lastIndexOf(sql, cursor)
    const start = at >= 0 && at + sql.length >= cursor ? at : text.indexOf(sql)
    if (start < 0) return toast('The query was changed since it ran, so change the name there.', 'bad')
    for (const from of [...places].reverse()) editor.current!.put(instead, start + from, start + from + was.length)
    editor.current!.reveal(start + places[0]! + instead.length)
    await run(false)
  }
  const opening = useRef(tab.question)
  useEffect(() => {
    if (!opening.current) return
    const { text, sql, extra } = opening.current
    opening.current = undefined
    asker.current?.ask(text, { sql, extra })
  }, [])
  const starts = useRef(tab.runs)
  useEffect(() => {
    if (!starts.current) return
    starts.current = undefined
    void run(false)
  }, [])
  const [building, setBuilding] = useState(false)
  /** What was built last, so that it can be changed there again. */
  const lastBuilt = useRef<{ sql: string; built: Built } | null>(null)
  const build = async (): Promise<void> => {
    if (!profile) return toast('Choose a connection first.', 'bad')
    if (await connect(profile.id)) setBuilding(true)
  }
  const [reviewing, setReviewing] = useState<string | null>(null)
  const review = async (): Promise<void> => {
    if (!profile) return toast('Choose a connection first.', 'bad')
    const sql = (editor.current?.selection()?.text ?? currentSql()).trim()
    if (!sql) return toast('Write a query first.')
    if (await connect(profile.id)) setReviewing(sql)
  }
  const rehearse = async (): Promise<void> => {
    if (!profile) return toast('Choose a connection first.', 'bad')
    const text = (editor.current?.selection()?.text ?? (tab.whole ? editor.current?.text() : undefined) ?? currentSql()).trim()
    if (!text) return toast('Write a change first.')
    if (!mustAsk(profile.id) && !canRehearse(text, profile)) return toast(profile.readOnly ? 'This connection is read-only.' : 'Only INSERT, UPDATE, DELETE and MERGE can be rehearsed.')
    const script = await withParams(text, engine)
    if (script !== null && (await leaveEdits()) && (await connect(profile.id))) setState({ rehearsing: { connection: profile.id, database, sql: script } })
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
    const end = !last || (!isSql(engine) && engine !== 'cassandra' && engine !== 'dynamo' && engine !== 'cosmos' && engine !== 'influx' && engine !== 'neo4j') || last.endsWith(';') ? '' : /(?:--|#|\/\/).*$/.test(last) ? '\n;' : ';'
    const start = text.trimEnd().length
    const lead = `${end}\n\n`
    at.put(lead, start, text.length)
    at.put(code, start + lead.length, start + lead.length)
  }
  useCommands({ rename: () => editor.current?.rename(), 'write-query': () => void write(), 'ask-ai': () => setAsking((open) => !open), 'save-query': () => void saveForLater(), run: () => void run(false), explain: () => void explain(), 'run-all': () => void run(true), cancel: stop, format: tidy, translate: () => startTranslating(), race: () => startRacing(), 'save-file': () => void save() }, active)

  /** The two statements that are selected or in the tab, or the one at the cursor beside that of another tab. */
  const startRacing = (): void => {
    if (!profile) return toast('Choose a connection first.', 'bad')
    if (!isSql(engine)) return toast('A speed test works with databases that take SQL.')
    const at = { connection: profile.id, database }
    const here = splitStatements(editor.current?.selection()?.text ?? editor.current?.text() ?? '', engine).filter((s) => judge(s.sql, engine).effect === 'read').map((s) => ({ ...at, sql: s.sql }))
    const elsewhere = getState().tabs.flatMap((t) => {
      const kind = t.type === 'query' && t.id !== tab.id ? profiles.find((p) => p.id === t.connectionId)?.engine : undefined
      const first = t.type === 'query' && isSql(kind) ? splitStatements(t.sql, kind)[0] : undefined
      return t.type === 'query' && kind && first && judge(first.sql, kind).effect === 'read' ? [{ connection: t.connectionId!, database: t.database, sql: first.sql }] : []
    })
    const current = here.find((s) => s.sql === currentSql().trim()) ?? here[0]
    setRacing(here.length === 2 ? [here[0]!, here[1]!] : [current ?? { ...at, sql: '' }, here.find((s) => s !== current) ?? elsewhere.at(-1) ?? { ...at, sql: current?.sql ?? '' }])
  }
  const startTranslating = (): void => {
    if (!translates(engine)) return toast('Queries of MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite and DuckDB can be translated.')
    const text = (editor.current?.selection()?.text ?? editor.current?.text() ?? '').trim()
    if (!text) return toast('Write a query first.')
    setTranslating({ sql: text, from: engine, to: null })
  }

  /** Runs the query of one result again, to show what the server made of the changes. */
  const reload = async (index: number, sql: string, repeated = false, maxRows = getState().settings.maxRows): Promise<void> => {
    if (busy.current || !profile) return
    busy.current = true
    setStatus(tab.id, { running: true })
    try {
      const report = await api.run(profile.id, { tab: tab.id, database: tab.database, script: sql, maxRows, manualCommit: false, ...(repeated ? { repeated } : {}) })
      const outcome = report.outcomes[0]
      const set = outcome?.results[0]
      if (!repeated && set) { keep(results.slice(index, index + 1)); ranAt.current = clock() }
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
    lastBuilt.current = null
    updateQuery(tab.id, { connectionId: id, database: connected[id]?.database ?? '' })
    keep(results)
    setResults([])
    void connect(id)
    const [there, text] = [profiles.find((p) => p.id === id)?.engine, editor.current?.text().trim()]
    if (text && translates(engine) && translates(there) && there !== engine) toast(`This was written for ${DIALECT_NAMES[engine]}.`, 'info', { label: `Translate to ${DIALECT_NAMES[there]}`, run: () => setTranslating({ sql: text, from: engine, to: id }) })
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
        {isSql(engine) && <span className="bar-line" />}
        {(isSql(engine) || engine === 'neo4j') && <button className="quiet" disabled={running} onClick={() => void explain()} title="Show how the server runs this statement">Explain</button>}
        {isSql(engine) && <button className="quiet" title="Look for mistakes and missing indexes before you run it" onClick={() => void review()}>Review</button>}
        {isRelational(engine) && <button className="quiet" disabled={running} title="Run a change, see every row before and after, and take it back" onClick={() => void rehearse()}>Rehearse</button>}
        {isSql(engine) && <span className="bar-line" />}
        {isSql(engine) && <button className="quiet" onClick={tidy}>Format</button>}
        {isSql(engine) && <button className="quiet" title="Make a query by clicking" onClick={() => void build()}>Build</button>}
        <PluginMenu kind="editor" title="Change the selection, or the whole text, with a plugin" onPick={changeWith} />
        <span className="bar-line" />
        <button className="quiet" aria-pressed={asking} title={titled('Get help with a query', 'ask-ai')} onClick={() => setAsking(!asking)}><Icon name="spark" />Ask AI</button>
        {writing && <button className="quiet" role="status" title="Stop" onClick={() => void api.stopAssistant(writing)}><span className="spinner" />Writing. Stop</button>}
        <button className="icon-button" aria-label="Save query" title={titled('Save query', 'save-query')} onClick={() => void saveForLater()}><Icon name="saved" /></button>
        <span className="grow" />
        {status?.transaction && (
          <span className="transaction">
            <span>Transaction open</span>
            <button disabled={running} onClick={() => void end('rollback')}>Roll back</button>
            <button className="primary" disabled={running} onClick={() => void end('commit')}>Commit</button>
          </span>
        )}
        {hasTransactions(engine) && <label data-app-only className="check" title="Hold changes in a transaction until you commit them">
          <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} />Commit manually
        </label>}
        <span className="pick">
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
        </span>
      </div>
      {logged && (
        <div className="from-log" role="status">
          <span>
            This looks like it was copied from {logged.from}.{logged.error ? ` The database said: ${logged.error}` : ''}
            {logged.open > 0 ? ` ${logged.open} ${logged.open === 1 ? 'place has' : 'places have'} no value in it.` : ''}
          </span>
          <button className="primary" onClick={() => { editor.current?.replace(logged.sql); editor.current?.focus() }}>
            {logged.filled > 0 ? `Make it a query with its ${logged.filled} ${logged.filled === 1 ? 'value' : 'values'}` : 'Keep only the query'}
          </button>
        </div>
      )}
      <div className="with-ask">
      <div className="split" ref={pane}>
        <div style={{ height: `${split}%` }} className="split-top">
          <Editor ref={editor} initial={tab.sql} engine={engine} schema={schema} known={names} offers={aiReady && !writing} checks={settings.checkNames} onOpen={(place, table) => openTable(tab.connectionId!, catalogDatabase(tab.connectionId!, database), place, table)} fontSize={settings.fontSize} wrap={settings.wrapLines} onChange={(sql) => updateQuery(tab.id, { sql })} />
        </div>
        <div className="splitter" role="separator" aria-orientation="horizontal" onPointerDown={drag} />
        <div className="split-bottom">
          {results.length > 1 && (
            <div className="result-tabs" role="tablist">
              {results.map((r, i) => (
                <button key={i} role="tab" aria-selected={i === shown} data-bad={r.error ? '' : undefined} title={r.sql.slice(0, 300)} onClick={() => setShown(i)}>
                  {i + 1}. {r.error ? 'Error' : r.plan ? 'Plan' : r.set.columns.length ? `${formatCount(r.set.rows.length)} ${r.set.rows.length === 1 ? 'row' : 'rows'}` : r.set.affected === null ? 'Done' : `${formatCount(r.set.affected)} changed`}
                </button>
              ))}
              {skipped > 0 && <span className="muted">{skipped} not run</span>}
            </div>
          )}
          {running ? <Running since={startedAt} /> : !result ? <div className="empty results-empty"><p>Results appear here.</p><p><KeysFor command="run">{tab.whole ? 'runs everything' : 'runs the statement at the cursor'}</KeysFor></p><p data-app-only><KeysFor command="ask-ai">asks AI to write it</KeysFor></p></div>
            : result.error ? <ErrorPanel error={result.error} sql={result.sql} engine={engine} columns={columnsFor(result.error, result.sql)} meant={meant(result.sql)} onMeant={(m) => void mean(result.sql, m)} onFix={() => void fix(result.error, result.sql)} {...(rest !== null && !manual ? { left: skipped, onGoOn: () => void goOn(rest) } : {})} />
            : result.plan ? <PlanView plan={result.plan.nodes} measured={result.plan.measured} measure={() => void explain(result.sql)} onAsk={() => void explainPlan(result.plan, result.sql)} onFaster={engine !== 'neo4j' && judge(result.sql, engine).effect === 'read' ? () => setFaster({ sql: result.sql, ...result.plan }) : undefined}
                canMeasure={judge(result.sql, engine).effect === 'read' && !(info && ['table', 'sqlite', 'clickhouse', 'oracle', 'snowflake', 'trino', 'redshift', 'databricks', 'hana', 'db2'].includes(planStyle(info.flavor, info.version)))} />
            : <ResultView key={shown} set={result.set} sql={result.sql} written={result.written} undo={result.undo} tab={tab} engine={engine} chart={chart} setChart={setChart} others={[...results.flatMap((r, i) => (i !== shown && r.set?.columns.length ? [{ label: `Result ${i + 1} of this run`, set: r.set }] : [])), ...earlier]}
                profile={profile} locked={manual || Boolean(status?.transaction)} drafts={drafts.get(result.set) ?? NO_DRAFTS} reload={(repeated, maxRows) => reload(shown, result.sql, repeated, maxRows)}
                setDrafts={(next) => setDrafts((all) => { const map = new Map(all); if (countDrafts(next)) map.set(result.set, next); else map.delete(result.set); return map })} />}
        </div>
      </div>
      {racing && <RaceDialog sides={racing} onClose={() => setRacing(null)} />}
      {translating && <TranslateDialog {...translating} onClose={() => setTranslating(null)} />}
      {building && profile && isSql(engine) && <BuildDialog connection={profile.id} database={catalogDatabase(profile.id, database)} slot={`${tab.id}:build`} engine={engine} known={names} start={lastBuilt.current?.built ?? null} onClose={() => setBuilding(false)}
        onUse={(sql, built, now) => {
          setBuilding(false)
          useAnswer(sql, lastBuilt.current?.sql ?? '')
          lastBuilt.current = { sql, built }
          if (now) void run(false)
        }} />}
      {reviewing !== null && profile && <ReviewDialog connection={profile.id} database={catalogDatabase(profile.id, database)} engine={engine} sql={reviewing} known={names} onClose={() => setReviewing(null)}
        onFix={(sql) => { useAnswer(sql, reviewing); setReviewing(sql) }}
        onAsk={() => { const sql = reviewing; setReviewing(null); setAsking(true); requestAnimationFrame(() => void asker.current?.ask('Review this query before I run it. Is anything wrong, risky or slow about it?', { sql })) }} />}
      {faster && profile && <FasterDialog connection={profile.id} database={database} sql={faster.sql} plan={faster.nodes} measured={faster.measured} onUse={(code) => useAnswer(code, faster.sql)} onClose={() => setFaster(null)} />}
      {asking && <AskPanel ref={asker} connection={profile?.id ?? null} database={tab.database} current={currentSql} result={result?.set?.columns.length ? { sql: result.sql, set: result.set } : null} connect={() => (profile ? connect(profile.id) : Promise.resolve(false))} onUse={useAnswer} catalog={names.catalog} keys={names.keys} onRun={(code, old) => { useAnswer(code, old); void run(false) }} onClose={() => setAsking(false)} />}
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

/** A name that is probably a slip of the pen, and the right one. */
interface Meant { was: string; instead: string; places: number[] }

export function ErrorPanel({ error, sql, engine, columns, meant = [], onMeant, onFix, left = 0, onGoOn }: { error: DbErrorInfo; sql?: string; engine?: Engine; columns?: string; meant?: Meant[]; onMeant?: (meant: Meant) => void; onFix?: () => void; left?: number; onGoOn?: () => void }): ReactElement {
  return (
    <div className="error-panel" role="alert">
      <h3>{error.message}</h3>
      {error.detail && <p>{error.detail}</p>}
      {error.hint && <p>{error.hint}</p>}
      {columns && <p>{columns}</p>}
      {error.code && <p className="muted">Code {error.code}</p>}
      {sql && <Sql engine={engine} text={sql.slice(0, 2000)} />}
      {(onFix || onGoOn || meant.length > 0) && (
        <p className="choices">
          {meant.slice(0, 3).map((m) => <button key={m.was} title={`Writes ${m.instead} in the query and runs it again`} onClick={() => onMeant?.(m)}><Icon name="play" />Change {m.was} to {m.instead}</button>)}
          {onFix && <button onClick={onFix}><Icon name="spark" />Fix with AI</button>}
          {onGoOn && <button title="Leaves this statement out, and does not stop at the next error" onClick={onGoOn}><Icon name="play" />Run the other {formatCount(left)}</button>}
        </p>
      )}
    </div>
  )
}

/** Larger results are not kept for comparing, so that memory stays free. */
const MOST_KEPT = 500_000
/** The most that one run gives back. */
const MOST_ROWS = 100_000
const cutSql = (sql: string): string => { const line = sql.replace(/\s+/g, ' ').trim(); return line.length > 48 ? `${line.slice(0, 47)}…` : line }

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
  /** Puts back the rows that the statement changed. */
  undo: StatementUndo | undefined
  tab: Tab
  engine: Engine
  profile: ProfileSummary | undefined
  /** An open transaction could hold the same rows, so nothing is edited beside it. */
  locked: boolean
  chart: ChartMemory | null
  setChart: (chart: ChartMemory | null) => void
  /** Results from before, and the others of the same run. */
  others: OtherResult[]
  drafts: RowDrafts
  setDrafts: (drafts: RowDrafts) => void
  reload: (repeated?: boolean, maxRows?: number) => Promise<void>
}
/** How the last result with these columns was looked at. */
interface ChartMemory { columns: string; config: ChartConfig | null; pivot?: PivotConfig; map?: MapConfig; graph?: true }
const columnsOf = (set: ResultSet): string => JSON.stringify(set.columns.map((c) => c.name))

function ResultView({ set: came, sql, written, undo, tab, engine, profile, locked, chart, setChart, others, drafts, setDrafts, reload }: ResultProps): ReactElement {
  const layout = useColumns(came.columns, null)
  const { hidden: hiddenColumns, setHidden: setHiddenColumns } = layout
  /** The result with its columns in the order chosen. Charts, pivots and comparisons go by it as it came. */
  const set = useMemo<ResultSet>(() => (layout.from ? { ...came, columns: layout.columns, rows: came.rows.map((row) => arrange(row, layout.from)) } : came), [came, layout.from])
  const [columnsOpen, setColumnsOpen] = useState(false)
  const kept = chart?.columns === columnsOf(came) && came.rows.length > 0 ? chart : null
  const [explaining, setExplaining] = useState(false)
  const [against, setAgainst] = useState<OtherResult | null>(null)
  const [choosing, setChoosing] = useState<{ x: number; y: number } | null>(null)
  const pivoted = against ? null : kept?.pivot ?? null
  const mapped = against || pivoted ? null : kept?.map ?? null
  const places = useMemo(() => suggestMap(came.columns, came.rows), [came])
  const seen = useVeiledSet(came)
  const graph = useMemo(() => (engine === 'neo4j' ? readGraph(came.columns, seen.rows) : null), [came, seen, engine])
  const netted = against || pivoted || mapped || !kept?.graph ? null : graph
  const drawn = against || pivoted || mapped || netted ? null : kept?.config ?? null
  /** The rows as they came, which can be edited. */
  const plain = !against && !pivoted && !drawn && !mapped && !netted
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [inspect, setInspect] = useState(false)
  const [look, setLook] = useState<Look>('table')
  const [tall, setTall] = useTall()
  const [sort, setSort] = useState<{ index: number; descending: boolean } | null>(null)
  const exporter = useExport()
  const [sheeting, setSheeting] = useState<{ personal?: true } | null>(null)

  const [summed, setSummed] = useState<number | null>(null)
  const [every, setEvery] = useState<number | null>(null)
  const [pinning, setPinning] = useState(false)
  const [combining, setCombining] = useState(false)
  const [scheduling, setScheduling] = useState(false)
  const [tracing, setTracing] = useState<number | null>(null)
  /** The rows before the last run, when that was a repeated one. */
  const before = useRef<{ set: ResultSet; from: string } | null>(null)
  const place = JSON.stringify([tab.connectionId, tab.database, sql])
  useEffect(() => { setEvery(null); setSummed(null); before.current = null }, [place])
  const [source, setSource] = useState<ResultSource | null>(null)
  const moveColumn = (from: number, to: number): void => {
    if (pending) return toast('Save or discard your changes first')
    const places = moved(set.columns.map((_, i) => i), from, to)
    rearranged(places, () => layout.move(from, to))
  }
  /** What is remembered by its place goes along: `places` says where each column was before. */
  const rearranged = (places: number[], run: () => void): void => {
    setSelection(null)
    setSummed(null)
    before.current = null
    setSort((s) => s && { ...s, index: places.indexOf(s.index) })
    run()
  }
  const undoIn = catalogDatabase(tab.connectionId ?? '', tab.database)
  const canUndo = useCanUndo(tab.connectionId ?? '', undoIn, undo)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let current = true
    // The same query again gives rows of the same tables. Any other could have the same column names.
    if (before.current?.from === place && columnsOf(before.current.set) === columnsOf(set)) return
    setSource(null)
    setSelection(null)
    if (!set.columns.length || !profile || profile.readOnly) return
    // Without this the rows can only be read, which needs no message.
    api.resultSource(profile.id, catalogDatabase(profile.id, tab.database), sql, came.columns).then((s) => { if (current) setSource(s) }, () => {})
    return () => { current = false }
  }, [came])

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

  // The server says for each column, as they came, which one of the table it is.
  const from = useMemo(() => (source && 'detail' in source ? { ...source, columns: arrange(source.columns, layout.from) } : null), [source, layout.from])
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
  const whole = from && profile ? (row: number) => (newAt(row) < 0 ? wholeValue(profile.id, catalogDatabase(profile.id, tab.database) || (engine === 'mysql' ? from.detail.schema : ''), from.detail, from.columns, set.rows[order[row]!]) : undefined) : undefined
  const veil = useVeil(set.columns, rows, from?.detail.name ?? '', order.length)
  const canEdit = (row: number, col: number): boolean => {
    if (veil.covers(row, col)) return false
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
  const paste = (at: CellRef, block: (string | null)[][], exact: boolean): void => {
    if (!from) return toast(why ?? 'These rows cannot be edited', 'bad')
    let next = drafts
    let left = 0
    for (const [r, line] of block.entries()) {
      for (const [c, value] of line.entries()) {
        if (at.row + r < rows.length && canEdit(at.row + r, at.col + c)) next = withEdit(next, at.row + r, at.col + c, value ?? (set.columns[at.col + c]!.kind === 'text' && !exact ? '' : null))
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

  const exportAs = async (format: ExportFormat, personal: boolean): Promise<void> => {
    const own = personal ? madeUp(set.columns, rows, from?.detail.name) : rows
    const complete = !set.truncated && !hasClipped(set)
    if (complete || judge(sql, engine).effect !== 'read') {
      if (format === 'xlsx' || format === 'parquet') {
        const saved = await attempt(() => api.saveSheet('result', set.columns, own, format))
        if (saved) toast(`Saved ${formatCount(saved.rows)} ${saved.rows === 1 ? 'row' : 'rows'}${complete ? '' : ', only the ones shown, because this statement cannot be run again safely'}${saved.note ? `. ${saved.note}.` : ''}`, 'good')
        return
      }
      if (!complete) toast('Only the rows shown are exported, because this statement cannot be run again safely.')
      const out = formatter(format, engine, null)
      const path = await attempt(() => api.saveText(`result.${extensionOf(format)}`, out.open(set.columns) + out.rows(own) + out.close()))
      if (path) toast(`Saved ${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'}`, 'good')
      return
    }
    await exporter.start(tab.connectionId!, tab.database, { format, source: { sql }, suggestedName: 'result', ...(personal ? { personal: true } : {}) })
  }

  const toSheet = async (place: SheetPlace, replace: boolean): Promise<void> => {
    const { personal } = sheeting!
    const complete = !set.truncated && !hasClipped(set)
    if (!complete && judge(sql, engine).effect === 'read') return exporter.send(tab.connectionId!, tab.database, { source: { sql }, place, replace, ...(personal ? { personal } : {}) })
    if (!complete) toast('Only the rows shown are sent, because this statement cannot be run again safely.')
    await exporter.send(tab.connectionId!, tab.database, { source: { columns: set.columns, rows: personal ? madeUp(set.columns, rows, from?.detail.name) : rows }, place, replace })
  }

  const undoButton = undo && profile && (canUndo
    ? <button disabled={saving || locked} title={locked ? 'Commit or roll back first' : 'See what this puts back, before it happens'} onClick={() => void undoStatement(profile, `${tab.id}:edit`, undoIn, undo, setSaving)}><Icon name="undo" />{saving ? 'Putting back' : 'Undo this change'}</button>
    : <span className="muted">Put back</span>)
  const focus = selection?.focus
  const column = focus && set.columns[focus.col]
  if (!set.columns.length) {
    return (
      <div className="message-panel">
        <h3>{set.cancelled ? 'Stopped' : set.affected === null ? 'Done' : `${formatCount(set.affected)} ${set.affected === 1 ? 'row' : 'rows'} changed`}</h3>
        <p className="muted">{formatDuration(set.durationMs)}{set.insertId ? `. New id ${set.insertId}` : ''}</p>
        {set.notices.map((n, i) => <p key={i} className="notice">{n}</p>)}
        {undoButton && <p>{undoButton}</p>}
      </div>
    )
  }
  return (
    <>
      {against ? <ResultCompare key={against.label} set={came} other={against} engine={engine} onClose={() => setAgainst(null)} /> : pivoted ? <PivotView set={came} config={pivoted} engine={engine} onMore={!locked && set.rows.length < MOST_ROWS && judge(sql, engine).effect === 'read' ? () => reload(false, MOST_ROWS) : undefined} onChange={(pivot) => setChart({ columns: columnsOf(came), config: null, pivot })} /> : netted ? <GraphView key={sql} graph={netted} connectionId={profile?.id ?? null} database={catalogDatabase(profile?.id ?? '', tab.database)} /> : mapped ? <MapView set={came} config={mapped} onChange={(map) => setChart({ columns: columnsOf(came), config: null, map })} /> : drawn ? <ChartView set={came} config={drawn} onChange={(config) => setChart({ columns: columnsOf(came), config })} /> : <div className="with-inspector">
        {look !== 'table' ? <OtherLook {...{ look, selection, engine }} columns={veil.columns} rows={veil.rows} onSelect={setSelection} hidden={hiddenColumns} /> : <Grid engine={engine} columns={veil.columns} rows={veil.rows} personal={veil.kinds} selection={selection} onSelect={setSelection} tall={tall}
          {...(from ? { table: { schema: from.detail.schema, name: from.detail.name } } : {})} whole={veil.whole(whole)}
          editing={{
            canEdit, onEdit: edit, onPaste: paste, onUndo: history.undo, onRedo: history.redo, optionsOf: (c) => optionsOf(set.columns[c]!.type), isDirty: (r, c) => (newAt(r) < 0 ? drafts.edits[order[r]!] : drafts.added[newAt(r)])?.[c] !== undefined, rowState: (r) => (newAt(r) >= 0 ? 'new' : drafts.deleted.has(order[r]!) ? 'deleted' : null),
          }}
          menu={(at) => (!from || locked ? [] : [
            { label: 'Set to NULL', disabled: !canEdit(at.row, at.col) || !from.detail.columns.find((c) => c.name === from.columns[at.col])?.nullable, run: () => edit(at.row, at.col, null) },
            { label: newAt(at.row) >= 0 ? 'Remove new row' : drafts.deleted.has(order[at.row]!) ? 'Keep row' : 'Delete row', danger: !drafts.deleted.has(order[at.row]!), run: () => remove(at) }, 'line',
          ])}
          kept={layout.kept} onKeep={layout.setKept} onMove={moveColumn} onColumns={() => setColumnsOpen(true)}
          hidden={hiddenColumns} onHide={setHiddenColumns} onSummary={setSummed} trace={profile && canTrace(engine) ? { label: 'Where it comes from…', run: setTracing } : undefined} changed={changed}
          setSort={(next) => { setSelection(null); setSort(next && { index: set.columns.findIndex((c) => c.name === next.column), descending: next.descending }) }}
          sort={sort ? { column: set.columns[sort.index]!.name, descending: sort.descending } : null}
          onSort={(name) => {
            const index = set.columns.findIndex((c) => c.name === name)
            setSelection(null)
            setSort((s) => (s?.index !== index ? { index, descending: false } : s.descending ? null : { index, descending: true }))
          }} />}
        {summed !== null && set.columns[summed] && <ColumnPanel personal={veil.kinds?.[summed] ?? null} column={set.columns[summed]} load={summary} of={set.truncated ? ' shown. The query has more' : ''} onClose={() => setSummed(null)} />}
        {inspect && !(column && focus) && <NothingPicked onClose={() => setInspect(false)} />}
        {inspect && column && focus && <Inspector columns={veil.columns} row={veil.rows[focus.row]} col={focus.col} onPick={(col) => setSelection({ anchor: { row: focus.row, col }, focus: { row: focus.row, col } })} onClose={() => setInspect(false)} canEdit={(col) => canEdit(focus.row, col)} onChange={(col, value) => edit(focus.row, col, value)}
          load={veil.whole(whole)?.(focus.row)} />}
      </div>}
      {choosing && <ContextMenu x={choosing.x} y={choosing.y} close={() => setChoosing(null)} items={others.map((o) => ({ label: o.label, checked: against?.set === o.set, run: () => setAgainst(o) }))} />}
      {columnsOpen && <ColumnsDialog of={{ ...layout, move: moveColumn, reset: () => { if (pending && layout.from) return toast('Save or discard your changes first'); rearranged(came.columns.map((_, i) => layout.from?.indexOf(i) ?? i), layout.reset) } }} onClose={() => setColumnsOpen(false)} />}
      {tracing !== null && profile && <LineageDialog profile={profile} database={tab.database || getState().connected[profile.id]?.database || ''} about={{ sql, column: tracing, name: set.columns[tracing]!.name }} onClose={() => setTracing(null)} />}
      {scheduling && profile && <ScheduleDialog schedule={newSchedule({ name: /^Query \d+$/.test(tab.title) ? '' : tab.title, connectionId: profile.id, database: tab.database, sql })} onClose={() => setScheduling(false)} />}
      {sheeting && <SheetDialog name={from?.detail.name ?? 'result'} onSend={(place, replace) => void toSheet(place, replace)} onCopy={() => copyValues({ columns: set.columns, rows: sheeting.personal ? madeUp(set.columns, rows, from?.detail.name) : rows, hidden: new Set(), selection: null, engine: engine ?? 'mysql' }, 'names')} onClose={() => setSheeting(null)} />}
      {combining && profile && <CombineDialog from={{ connectionId: profile.id, database: catalogDatabase(profile.id, tab.database) || tab.database, source: { sql }, name: from?.detail.name ?? (/^Query \d+$/.test(tab.title) ? 'result' : tab.title) }} onClose={() => setCombining(false)} />}
      {explaining && profile && <WhyChange about={{ connection: profile.id, database: tab.database, sql, set: came }} onClose={() => setExplaining(false)} />}
      {pinning && profile && <PinDialog set={came} sql={sql} written={written} engine={engine} connectionId={profile.id} database={tab.database} title={/^Query \d+$/.test(tab.title) ? '' : tab.title} chart={drawn} onClose={() => setPinning(false)} />}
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
        {set.truncated && <span className="warn" title="There are more rows. Export to get every row, or raise the limit in Settings.">More rows not shown</span>}
        {set.cancelled && <span className="warn">Stopped early</span>}
        {set.notices.length > 0 && <span className="notice" title={set.notices.join('\n')}>{set.notices[0]}</span>}
        {plain && from && !locked && <button className="quiet" disabled={saving} onClick={() => { setDrafts({ ...drafts, added: [...drafts.added, {}] }); const at = { row: rows.length, col: 0 }; setSelection({ anchor: at, focus: at }) }}><Icon name="plus" />Add row</button>}
        {plain && hiddenColumns.size > 0 && <button className="link" onClick={() => setHiddenColumns(new Set())}>Show {hiddenColumns.size} hidden</button>}
        {plain && <SelectionSummary hidden={hiddenColumns} columns={veil.columns} rows={veil.rows} selection={selection} />}
        {plain && !pending && !isBlock(selection) && (from && !locked ? <span className="hint">Double-click to edit {from.detail.name}</span> : why && <span className="hint" title={why}><Icon name="lock" size={12} /> {why}</span>)}
        <span className="grow" />
        {undoButton}
        {repeats && !locked && <RepeatButton every={every} setEvery={setEvery} waits={pending > 0 ? 'Waits until your changes are saved' : null} title="Run this query again every few seconds, and mark what changed" />}
        <ExportStatus rows={exporter.running} stop={exporter.stop} />
        {plain && <LookButton look={look} onLook={setLook} tall={tall} onTall={setTall} onColumns={() => setColumnsOpen(true)} disabled={!set.columns.length} />}
        {plain && <CopyMenu columns={veil.columns} rows={veil.rows} selection={selection} whole={veil.whole(whole)} hidden={hiddenColumns} engine={engine} table={from ? { schema: from.detail.schema, name: from.detail.name } : undefined} />}
        <ExportMenu engine={engine} onPick={(f, personal) => void exportAs(f, personal)} onSheet={(personal) => setSheeting(personal ? { personal } : {})} onCombine={repeats && !locked && profile ? () => setCombining(true) : undefined} disabled={exporter.running !== null} />
        {repeats && !locked && profile && <button className="quiet" title="Put this on a dashboard" onClick={() => setPinning(true)}><Icon name="dashboards" />Pin</button>}
        {repeats && !locked && profile && <button className="icon-button" aria-label="Run on a schedule" title="Run this on a schedule" onClick={() => setScheduling(true)}><Icon name="schedule" /></button>}
        {repeats && !locked && profile && isSql(engine) && !pending && pointsOf(set.columns, set.rows) && <button className="quiet" title="See which parts of the data made a number go up or down" onClick={() => setExplaining(true)}><Icon name="spark" />Why?</button>}
        {others.length > 0 && <button className="quiet" aria-pressed={against !== null} aria-haspopup="menu" disabled={pending > 0} title={pending ? 'Save or discard your changes first' : 'See what is different from an earlier run, or from another result'} onClick={(e) => { const box = e.currentTarget.getBoundingClientRect(); setChoosing({ x: box.left, y: box.top - 40 - others.length * 30 }) }}><Icon name="compare" />Compare</button>}
        <button className="quiet" aria-pressed={pivoted !== null} disabled={!set.rows.length || pending > 0} title="Group the rows, with the values of a column across the top" onClick={() => { setAgainst(null); setChart(pivoted ? null : { columns: columnsOf(came), config: null, pivot: suggestPivot(came.columns, came.rows) }) }}><Icon name="table" />Pivot</button>
        <button className="quiet" aria-pressed={drawn !== null} disabled={!set.rows.length} onClick={() => { setAgainst(null); setChart(drawn ? null : { columns: columnsOf(came), config: suggestChart(came.columns, came.rows) }) }}><Icon name="chart" />Chart</button>
        {(places || mapped) && <button className="quiet" aria-pressed={mapped !== null} title="Show the places in this result on a map" onClick={() => { setAgainst(null); setChart(mapped ? null : { columns: columnsOf(came), config: null, map: places! }) }}><Icon name="map" />Map</button>}
        {(graph || netted) && <button className="quiet" aria-pressed={netted !== null} title="Draw the nodes and how they are connected" onClick={() => { setAgainst(null); setChart(netted ? null : { columns: columnsOf(came), config: null, graph: true }) }}><Icon name="graph" />Graph</button>}
        {plain && <button className="quiet" aria-pressed={inspect} onClick={() => setInspect(!inspect)}><Icon name="panel" />Value</button>}
      </div>
    </>
  )
}
