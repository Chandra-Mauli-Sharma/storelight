import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { athenaOf } from '../../shared/athena'
import type { BrowsePage, BrowseRequest, Cell, ColumnFilter, FilePreview, DbErrorInfo, FilterOp, RowChange, TableDetail } from '../../shared/types'
import { filterFrom, filterQuestion } from '../../shared/assistant'
import { isHashTable } from '../../shared/redis'
import { hasSchemas, isClipped, isRelational, isSql, isStateless, rowNoun, type Engine } from '../../shared/types'
import { connect, formatCount, formatDuration, keepEditsFirst } from './actions'
import { arrange } from '../../shared/columnLayout'
import { ColumnsDialog, useColumns } from './columns'
import { useCommands } from './commands'
import { Designer } from './Designer'
import { ask } from './dialogs'
import { CombineDialog } from './CombineDialog'
import { ExportMenu, ExportStatus, useExport } from './ExportMenu'
import { SheetDialog } from './SheetDialog'
import { copyValues, CopyMenu } from './copying'
import { LookButton, OtherLook, useTall, type Look } from './Looks'
import { canTrace, LineageDialog } from './LineageDialog'
import { Grid, Inspector, NothingPicked, wholeValue, type CellRef, SelectionSummary } from './Grid'
import { Sql } from './Sql'
import { useUndo } from './undo'
import { ColumnPanel } from './ColumnPanel'
import { RepeatButton, useRepeat } from './Repeat'
import { CleanDialog } from './CleanDialog'
import { HistoryDialog } from './HistoryDialog'
import { NearDialog } from './NearDialog'
import { vectorColumns } from '../../shared/nearest'
import { canKeepHistory, HISTORY_TABLE } from '../../shared/tableHistory'
import { ReplaceDialog, type Found } from './ReplaceDialog'
import { cleanable } from '../../shared/clean'
import { replaceSql, type Replacing } from '../../shared/replace'
import { canSummarise } from '../../shared/columnSummary'
import { changedCells, rowChanges, WATCH_LIMIT, type SeenChange } from '../../shared/watch'
import { optionsOf } from '../../shared/options'
import { Icon } from './icons'
import { ImportDialog } from './ImportDialog'
import type { MenuItem } from './menu'
import { ErrorPanel } from './QueryTab'
import { useShown } from './shown'
import { api, errorInfo } from './request'
import { putRowsBack, saveRows, useSaves } from './saveRows'
import { madeUp, useVeil } from './veil'
import { attempt, catalogDatabase, openTable, setState, setStatus, tableChanged, toast, useApp, type TableTab as Tab } from './state'

type Draft = Record<string, string | null>
/** Cassandra knows no opposite of a condition, and does not look for what is missing. */
const CQL_OPS: FilterOp[] = ['=', '<', '<=', '>', '>=', 'contains', 'starts with', 'in']
const OPS: FilterOp[] = ['=', '!=', '<', '<=', '>', '>=', 'contains', 'starts with', 'in', 'is null', 'is not null']

export function TableTab({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const connected = useApp((s) => Boolean(s.connected[tab.connectionId]))
  const connecting = useApp((s) => Boolean(s.connecting[tab.connectionId]))
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [opened, setOpened] = useState(connected)
  useEffect(() => { if (connected) setOpened(true) }, [connected])
  if (opened) return <OpenTable tab={tab} active={active} />
  // The tab is from the last time. Nothing connects on its own, because that can ask for a password or reach production.
  return (
    <div className="asleep">
      <Icon name="table" size={28} />
      <strong>{tab.title}</strong>
      <span className="muted">{profile?.name} is not connected.</span>
      <button className="primary" disabled={connecting} onClick={() => void connect(tab.connectionId)}>{connecting ? 'Connecting' : 'Connect'}</button>
    </div>
  )
}

function OpenTable({ tab, active }: { tab: Tab; active: boolean }): ReactElement {
  const [view, setView] = useState<'data' | 'structure' | 'definition'>(tab.view ?? 'data')
  const [detail, setDetail] = useState<TableDetail | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const { database } = tab
  const engine = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId)?.engine)
  const redis = engine === 'redis'

  const loadDetail = useCallback(async () => {
    try {
      setDetail(await api.table(tab.connectionId, database, tab.schema, tab.table))
      setError(null)
    } catch (e) {
      setError(errorInfo(e))
    }
  }, [tab.connectionId, database, tab.schema, tab.table])
  useEffect(() => void loadDetail(), [loadDetail])

  const [bar, setBar] = useState<HTMLElement | null>(null)

  return (
    <div className="tab-body">
      <div className="toolbar table-bar">
        <div className="segments" role="tablist">
          {([{ v: 'data', label: 'Data' }, { v: 'structure', label: 'Structure' }, { v: 'definition', label: 'Definition' }] as const).filter(({ v }) => v !== 'definition' || (!redis && engine !== 'firestore')).map(({ v, label }) => (
            <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)}>{label}</button>
          ))}
        </div>
        <div className="table-actions" ref={setBar} hidden={view !== 'data'} />
        {view !== 'data' && <><span className="grow" /><span className="muted path">{redis ? tab.schema : `${tab.schema}.${tab.table}`}{detail && detail.kind !== 'table' ? `, ${detail.kind}` : ''}</span></>}
      </div>
      {error ? <ErrorPanel error={error} /> : !detail ? <p className="empty">Loading</p> : (
        <>
          <div className="fill" hidden={view !== 'data'}><DataView tab={tab} database={database} detail={detail} bar={bar} active={active && view === 'data'} reloadDetail={loadDetail} /></div>
          {view === 'structure' && <Structure tab={tab} detail={detail} />}
          {view === 'definition' && <Definition engine={engine} tab={tab} database={database} detail={detail} />}
        </>
      )}
    </div>
  )
}

function DataView({ tab, database, detail: given, bar, active, reloadDetail }: {
  tab: Tab
  database: string
  detail: TableDetail
  /** Where the buttons go, beside the choice of view. */
  bar: HTMLElement | null
  active: boolean
  reloadDetail: () => Promise<void>
}): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const givenColumns = useMemo(() => given.columns.map((c) => ({ name: c.name, type: c.type, kind: c.kind })), [given])
  const layout = useColumns(givenColumns, JSON.stringify([tab.connectionId, database, tab.schema, tab.table]))
  const { hidden: hiddenColumns, setHidden: setHiddenColumns } = layout
  // From here on everything counts the columns in the order they are shown.
  const detail = useMemo<TableDetail>(() => ({ ...given, columns: arrange(given.columns, layout.from) }), [given, layout.from])
  const [choosing, setChoosing] = useState(false)
  const pageSize = useApp((s) => s.settings.pageSize)
  const [request, setRequest] = useState<BrowseRequest>({ schema: tab.schema, table: tab.table, filters: tab.filters ?? [], rawWhere: '', sort: null, limit: pageSize, offset: 0 })
  const [page, setPage] = useState<BrowsePage | null>(null)
  const places = useRef(layout.from)
  places.current = layout.from
  const [error, setError] = useState<DbErrorInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [counted, setTotal] = useState<string | null>(null)
  const [selection, setSelection] = useState<{ anchor: CellRef; focus: CellRef } | null>(null)
  const [inspect, setInspect] = useState(false)
  const [look, setLook] = useState<Look>('table')
  const [tall, setTall] = useTall()
  const [tracing, setTracing] = useState<string | null>(null)
  const [filterOpen, setFilterOpen] = useState(false)
  const [edits, setEdits] = useState<Record<number, Draft>>({})
  const [deleted, setDeleted] = useState<Set<number>>(new Set())
  const [added, setAdded] = useState<Draft[]>([])
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState<FilePreview | null>(null)
  const [combining, setCombining] = useState(false)
  /** What find and replace starts with. */
  const [replacing, setReplacing] = useState<string | null>(null)
  /** The column that cleaning up starts with. */
  const [near, setNear] = useState<{ row?: Record<string, string> } | null>(null)
  const vectors = vectorColumns(detail.columns, profile?.engine).length > 0
  const [past, setPast] = useState<Record<string, string> | null>(null)
  const [cleaning, setCleaning] = useState<string | null>(null)
  const [summed, setSummed] = useState<string | null>(null)
  const [every, setEvery] = useState<number | null>(null)
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set())
  const [seen, setSeen] = useState<(SeenChange & { at: number })[]>([])
  const [seenOpen, setSeenOpen] = useState(false)
  // What the rows are told apart by, and which values are covered, as they are when the rows come in.
  const watching = useRef<{ columns: string[]; keys: string[]; hidden: (row: number, col: number) => boolean }>({ columns: [], keys: [], hidden: () => false })
  const exporter = useExport()
  const [sheeting, setSheeting] = useState<{ personal?: true } | null>(null)
  const latest = useRef(0)

  const pending = Object.keys(edits).filter((r) => !deleted.has(Number(r))).length + deleted.size + added.length
  const noun = rowNoun(profile?.engine)
  const redis = profile?.engine === 'redis'
  const editable = detail.kind === 'table' && detail.rowKey.length > 0 && !profile?.readOnly
  // A message stays as it is, and new ones can be added.
  const growing = profile?.engine === 'kafka' && !profile.readOnly
  const why = growing ? 'Messages stay as they are' : profile?.readOnly ? 'Read-only connection' : detail.kind !== 'table' ? (profile?.engine === 'elastic' ? 'Open the index behind this alias to edit its documents' : 'Views cannot be edited here') : profile?.engine === 'elastic' ? 'A data stream only takes new documents' : profile?.engine === 'mongodb' ? 'Time series cannot be edited here' : profile?.engine === 'clickhouse' ? 'ClickHouse has no unique keys, so change rows with a query' : isStateless(profile?.engine) || profile?.engine === 'redshift' ? 'This server does not check its keys, so change rows with a query' : profile?.engine === 'cassandra' ? 'Counters and tables of the server cannot be edited here' : profile?.engine === 'dynamo' ? 'This table has no key that can be used here' : 'No primary key, so rows cannot be edited safely'

  useEffect(() => setStatus(tab.id, { edits: pending }), [pending, tab.id])

  const shownRows = (p: BrowsePage): Cell[][] => { const { current } = places; return current ? p.result.rows.map((r) => arrange(r, current)) : p.result.rows }
  const load = useCallback(async (next: BrowseRequest, repeated?: BrowsePage) => {
    const turn = ++latest.current
    setLoading(true)
    setStatus(tab.id, { running: true })
    try {
      const result = await api.browse(tab.connectionId, tab.id, database, next)
      if (turn !== latest.current) return
      setPage(result)
      setChanged(repeated ? changedCells(shownRows(repeated), shownRows(result)) : new Set())
      if (repeated) {
        const { columns: names, keys, hidden } = watching.current
        const now = Date.now()
        const more = rowChanges(names, keys, shownRows(repeated), shownRows(result), hidden).map((c) => ({ ...c, at: now }))
        if (more.length) setSeen((list) => [...more, ...list].slice(0, WATCH_LIMIT))
      } else setSeen([])
      setError(null)
      setRequest(next)
      setEdits({})
      setDeleted(new Set())
      setAdded([])
      if (!repeated || result.result.rows.length < repeated.result.rows.length) setSelection(null)
    } catch (e) {
      if (turn === latest.current) setError(errorInfo(e))
    } finally {
      if (turn === latest.current) {
        setLoading(false)
        setStatus(tab.id, { running: false })
      }
    }
  }, [tab.connectionId, tab.id, database])
  useEffect(() => void load(request), [])
  const reread = useApp((s) => s.reread[tab.id] ?? 0)
  useEffect(() => { if (reread && !pending) void load(request) }, [reread])

  const shown = useShown()
  useRepeat(every, shown && pending === 0 && !error && !saving, async () => { if (!loading && page) await load(request, page) })
  const { filters: summedFilters, rawWhere: summedWhere } = request
  const counting = useRef('')
  const countColumn = useCallback(() => api.summarizeColumn(tab.connectionId, (counting.current = `${tab.id}:summary:${crypto.randomUUID()}`), database, { ...request, sort: null }, summed!), [summed, summedFilters, summedWhere, database])

  /** Every reload drops unsaved edits, so ask first when there are any. */
  const go = async (change: Partial<BrowseRequest>): Promise<void> => {
    if (pending > 0) {
      const yes = await ask({ title: 'Discard your changes?', body: <p>You have {pending} unsaved {pending === 1 ? 'change' : 'changes'} on this page.</p>, confirm: 'Discard', danger: true })
      if (!yes) return
    }
    if (change.filters || change.rawWhere !== undefined) setTotal(null)
    await load({ ...request, limit: pageSize, ...change })
  }

  const { columns } = layout
  const loaded = useMemo<Cell[][]>(() => (page ? (layout.from ? page.result.rows.map((r) => arrange(r, layout.from)) : page.result.rows) : []), [page, layout.from])
  // The table may have gained or lost columns since it was described.
  const outOfDate = page !== null && page.result.columns.map((c) => c.name).join('\0') !== givenColumns.map((c) => c.name).join('\0')
  useEffect(() => { if (outOfDate) void reloadDetail() }, [outOfDate, reloadDetail])

  const rows = useMemo<Cell[][]>(() => [
    ...loaded.map((row, r) => (edits[r] ? row.map((cell, c) => { const d = edits[r]![columns[c]!.name]; return d === undefined ? cell : d }) : row)),
    // A missing value shows as "default".
    ...added.map((draft) => columns.map((c) => draft[c.name] as Cell)),
  ], [loaded, edits, added, columns])

  const moveColumn = (a: number, b: number): void => { setSelection(null); setChanged(new Set()); layout.move(a, b) }
  const veil = useVeil(columns, rows, tab.table, loaded.length)
  watching.current = { columns: columns.map((c) => c.name), keys: detail.rowKey, hidden: veil.covers }
  const canEdit = (row: number, col: number): boolean => {
    const column = detail.columns[col]
    // What is covered cannot be told from what was typed.
    if (veil.covers(row, col)) return false
    // MongoDB and Elasticsearch never let the _id of a document change.
    if ((profile?.engine === 'mongodb' || profile?.engine === 'elastic' || profile?.engine === 'couch') && column?.name === '_id' && row < loaded.length) return false
    if (profile?.engine === 'qdrant' && column?.name === 'id' && row < loaded.length) return false
    if (profile?.engine === 'firestore' && column?.name === '__name__' && row < loaded.length) return false
    // Redis never changes the type of a key.
    if (redis && column?.name === 'type' && column.type === 'type' && row < loaded.length) return false
    if (growing ? row < loaded.length || column?.name === 'offset' : !editable) return false
    if (!column || column.generated || deleted.has(row) || saving) return false
    if (/^(?:geometry|point|linestring|polygon|multi|geomcollection)/i.test(column.type) && profile?.engine === 'mysql') return false
    return !isClipped(loaded[row]?.[col])
  }
  const edit = (row: number, col: number, value: string | null): void => {
    const name = columns[col]!.name
    if (row >= loaded.length) {
      setAdded((all) => all.map((d, i) => (i === row - loaded.length ? { ...d, [name]: value } : d)))
      return
    }
    setEdits((all) => {
      const draft = { ...all[row], [name]: value }
      if (loaded[row]![col] === value) delete draft[name]
      const next = { ...all, [row]: draft }
      if (!Object.keys(draft).length) delete next[row]
      return next
    })
  }
  const removeSelected = (): void => {
    if (!selection) return
    const [top, bottom] = [Math.min(selection.anchor.row, selection.focus.row), Math.max(selection.anchor.row, selection.focus.row)]
    const picked = Array.from({ length: bottom - top + 1 }, (_, i) => top + i)
    const existing = picked.filter((r) => r < loaded.length)
    const restore = existing.length > 0 && existing.every((r) => deleted.has(r))
    setDeleted((d) => {
      const next = new Set(d)
      for (const r of existing) restore ? next.delete(r) : next.add(r)
      return next
    })
    const dropped = new Set(picked.filter((r) => r >= loaded.length).map((r) => r - loaded.length))
    if (dropped.size) {
      setAdded((all) => all.filter((_, i) => !dropped.has(i)))
      setSelection(null)
    }
  }
  const pasteAt = (at: CellRef, block: (string | null)[][], exact: boolean): void => {
    const extra = at.row + block.length - rows.length
    if (extra > 0) setAdded((all) => [...all, ...Array.from({ length: extra }, (): Draft => ({}))])
    let skipped = 0
    for (const [r, line] of block.entries()) {
      for (const [c, value] of line.entries()) {
        const column = columns[at.col + c]
        if (!column || !canEdit(at.row + r, at.col + c)) skipped++
        // A spreadsheet has no NULL. An empty cell can only be text in a text column.
        else edit(at.row + r, at.col + c, value ?? (column.kind === 'text' && !exact ? '' : null))
      }
    }
    if (skipped) toast(`${skipped} ${skipped === 1 ? 'value does' : 'values do'} not fit here and ${skipped === 1 ? 'was' : 'were'} left out.`)
  }
  const duplicate = (row: number): void => {
    if (rows[row]!.some(isClipped)) return toast('This row has a value that is too large to copy here.', 'bad')
    const copy: Draft = {}
    for (const [i, c] of detail.columns.entries()) {
      const cell = rows[row]![i]
      if (!c.autoIncrement && !c.generated && cell !== undefined && !(growing && /^(?:partition|offset|time)$/.test(c.name))) copy[c.name] = cell as string | null
    }
    setAdded((all) => [...all, copy])
    setSelection({ anchor: { row: rows.length, col: 0 }, focus: { row: rows.length, col: 0 } })
  }
  const databaseOf = (schema: string): string => (hasSchemas(profile?.engine) ? tab.database : schema)
  /** The filters that find the other end of a key, or null when a part of it is empty. */
  const keyFilters = (row: number, from: string[], to: string[]): ColumnFilter[] | null => {
    const list = from.map((name, i): ColumnFilter | null => {
      const cell = rows[row]?.[columns.findIndex((c) => c.name === name)]
      return typeof cell === 'string' ? { column: to[i]!, op: '=', value: cell } : null
    })
    return list.every((f) => f !== null) ? list : null
  }
  const follow = (at: CellRef): (() => void) | null => {
    const key = detail.foreignKeys.find((f) => f.columns.includes(columns[at.col]!.name))
    const filters = key && keyFilters(at.row, key.columns, key.refColumns)
    return filters ? () => openTable(tab.connectionId, databaseOf(key.refSchema), key.refSchema, key.refTable, filters) : null
  }
  const menu = (at: CellRef): MenuItem[] => {
    const column = columns[at.col]!
    const cell = rows[at.row]?.[at.col]
    const items: MenuItem[] = []
    const go = follow(at)
    if (go) items.push({ label: 'Open the row this points to', run: go })
    for (const key of detail.referencedBy.slice(0, 12)) {
      const filters = keyFilters(at.row, key.refColumns, key.columns)
      if (filters) items.push({ label: `Show ${key.table} with this ${key.columns.join(', ')}`, run: () => openTable(tab.connectionId, databaseOf(key.schema), key.schema, key.table, filters) })
    }
    if (items.length) items.unshift({ heading: 'Linked rows' })
    if (cell !== undefined && !isClipped(cell)) {
      items.push({ heading: 'This value' })
      const add = (op: FilterOp): void => void filterBy(op, column.name, cell ?? '')
      if (editable && cell && column.kind === 'text') items.push({ label: 'Replace this text…', run: () => setReplacing(cell) })
      if (editable && profile && cleanable(detail, profile.engine).some((c) => c.name === column.name)) items.push({ label: `Clean up ${column.name}…`, run: () => clean(column.name) })
      items.push(
        { label: 'Filter by this value', run: () => add(cell === null ? 'is null' : '=') },
        { label: 'Leave out this value', run: () => add(cell === null ? 'is not null' : '!=') },
      )
    }
    if (growing) items.push({ heading: 'Make changes' }, { label: at.row < loaded.length ? 'Send it again…' : 'Leave it out', run: () => (at.row < loaded.length ? duplicate(at.row) : removeSelected()) })
    if (editable) {
      const box = selection && [selection.anchor, selection.focus]
      const inside = (r: number, c: number): boolean => !box || (r >= Math.min(...box.map((b) => b.row)) && r <= Math.max(...box.map((b) => b.row)) && c >= Math.min(...box.map((b) => b.col)) && c <= Math.max(...box.map((b) => b.col)))
      items.push(
        { heading: 'Make changes' },
        { label: 'Set to NULL', disabled: !detail.columns[at.col]?.nullable || !canEdit(at.row, at.col), run: () => {
          for (let r = 0; r < rows.length; r++) for (let c = 0; c < columns.length; c++) if (inside(r, c) && canEdit(r, c) && detail.columns[c]!.nullable) edit(r, c, null)
        } },
        { label: `Duplicate ${noun}`, run: () => duplicate(at.row) },
        { label: deleted.has(at.row) ? `Keep ${noun}` : `Delete ${noun}`, danger: !deleted.has(at.row), run: removeSelected },
      )
    }
    if ((vectors || (canKeepHistory(profile?.engine) && detail.kind === 'table' && detail.name !== HISTORY_TABLE)) && detail.rowKey.length > 0 && loaded[at.row]) {
      const key = detail.rowKey.map((name) => [name, loaded[at.row]![columns.findIndex((c) => c.name === name)]] as const)
      const row = Object.fromEntries(key) as Record<string, string>
      if (key.every(([, v]) => typeof v === 'string')) items.push({ heading: 'Look into it' },
        ...(vectors ? [{ label: 'Rows that mean the same…', run: () => setNear({ row }) }] : []),
        ...(canKeepHistory(profile?.engine) && detail.kind === 'table' && detail.name !== HISTORY_TABLE ? [{ label: 'History of this row…', run: () => setPast(row) }] : []))
    }
    return items
  }
  const filterBy = (op: FilterOp, column: string, value: string): Promise<void> => {
    setFilterOpen(true)
    return go({ filters: [...request.filters, { column, op, value }], offset: 0 })
  }
  const draft = useMemo(() => ({ edits, deleted, added }), [edits, deleted, added])
  const history = useUndo(draft, page, (d) => { setEdits(d.edits); setDeleted(d.deleted); setAdded(d.added) })
  const discard = (): void => { setEdits({}); setDeleted(new Set()); setAdded([]); setSelection(null) }

  const changes = (): RowChange[] => {
    const keyOf = (r: number): Record<string, string> => Object.fromEntries(detail.rowKey.map((name) => {
      const cell = loaded[r]![columns.findIndex((c) => c.name === name)]
      if (typeof cell !== 'string') throw new Error(`Row ${r + 1} has no usable value in ${name}.`)
      return [name, cell]
    }))
    return [
      // Deletes go first, so that a new row can reuse a key.
      ...[...deleted].map((r): RowChange => ({ type: 'delete', key: keyOf(r) })),
      ...Object.entries(edits).filter(([r]) => !deleted.has(Number(r))).map(([r, set]): RowChange => ({
        type: 'update', key: keyOf(Number(r)), set,
        // Redis has another command for each type.
        before: Object.fromEntries([...Object.keys(set), ...(redis && columns.some((c) => c.name === 'type' && c.type === 'type') ? ['type'] : [])].map((name) => [name, loaded[Number(r)]![columns.findIndex((c) => c.name === name)]!])),
      })),
      ...added.map((values): RowChange => ({ type: 'insert', values })),
    ]
  }
  const save = async (): Promise<void> => {
    if (!pending || !profile || saving) return
    if (!(await saveRows(profile, tab.id, database, detail, changes, setSaving, () => putBackNow.current()))) return
    setTotal(null)
    await load(request)
  }
  const saves = useSaves(tab.connectionId, database, detail)
  const putBack = async (): Promise<void> => {
    if (!profile || saving || !saves) return
    if (pending) return toast('Save or discard your new changes first')
    if (!(await putRowsBack(profile, tab.id, database, detail, setSaving))) return
    setTotal(null)
    await load(request)
  }
  // The message with Undo stays while the tab goes on, so it asks for what is true then.
  const putBackNow = useRef(putBack)
  putBackNow.current = putBack
  useCommands({
    refresh: () => void go({}), 'save-file': () => void save(),
    cancel: () => { if (loading) void attempt(() => api.cancel(tab.connectionId, tab.id)) },
  }, active)
  /** Fills in the new values as edits, to be looked at and saved like any other. */
  const replaceHere = (found: Found[]): void => {
    for (const { row, column, to } of found) edit(row, columns.findIndex((c) => c.name === column), to)
    setReplacing(null)
  }
  const clean = (column: string): void => {
    if (pending) return void toast('Save or discard your new changes first')
    setReplacing(null)
    setCleaning(column)
  }
  const replaceEverywhere = (r: Replacing): void => {
    if (pending) return void toast('Save or discard your new changes first')
    setReplacing(null)
    setState({ rehearsing: { connection: tab.connectionId, database, sql: replaceSql(r, detail, request, profile!.engine as 'mysql') } })
  }

  const focus = selection?.focus
  const estimate = useApp((s) => s.objects[JSON.stringify([tab.connectionId, tab.database, tab.schema])]?.find((o) => o.name === tab.table)?.rowEstimate)
  const filters = request.filters.length + (request.rawWhere.trim() ? 1 : 0)
  const from = request.offset + 1
  const whole = veil.whole(isRelational(profile?.engine) ? (row: number) => (row < loaded.length ? wholeValue(tab.connectionId, database, detail, columns.map((c) => c.name), loaded[row]) : undefined) : undefined)
  const to = request.offset + loaded.length
  // The last page shows how many rows there are, unless the server did not look at all of them.
  const total = counted ?? (page && !page.hasMore && !page.note && loaded.length ? String(to) : null)
  const count = async (): Promise<void> => {
    const n = await attempt(() => api.count(tab.connectionId, tab.id, database, request))
    if (n !== undefined) setTotal(n)
  }

  return (
    <>
      {bar && createPortal(<>
        <button className="quiet" aria-pressed={filterOpen || filters > 0} onClick={() => setFilterOpen(!filterOpen)}><Icon name="filter" />Filter{filters > 0 ? ` (${filters})` : ''}</button>
        <button className="quiet" onClick={() => void go({})} disabled={loading}><Icon name="refresh" />Refresh</button>
        <span className="divider" />
        {(editable || growing) && (
            <button className="quiet" onClick={() => {
              setAdded([...added, {}])
              setSelection({ anchor: { row: rows.length, col: 0 }, focus: { row: rows.length, col: 0 } })
            }}><Icon name="plus" />Add {noun}</button>
        )}
        {editable ? (
          <>
            <button className="quiet" disabled={!selection} onClick={removeSelected}><Icon name="trash" />{selection && deleted.has(selection.focus.row) ? `Keep ${noun}` : `Delete ${noun}`}</button>
            <button className="quiet" disabled={!page} title="Find and replace" onClick={() => setReplacing('')}><Icon name="find" />Replace</button>
            {saves > 0 && <button className="quiet" disabled={pending > 0 || saving} title="Put back what you last saved in this table" onClick={() => void putBack()}><Icon name="undo" />Undo save</button>}
          </>
        ) : <span className="muted"><Icon name="lock" size={13} /> {why}</span>}
        {vectors && <button className="quiet" title="Find rows by what they mean" onClick={() => setNear({})}><Icon name="spark" />By meaning</button>}
        <span className="grow" />
        {detail.kind === 'table' && !profile?.readOnly && (
          <button className="quiet" onClick={() => void attempt(() => api.openImport()).then((file) => file && setImporting(file))}><Icon name="upload" />Import</button>
        )}
      </>, bar)}
      {filterOpen && <FilterBar tab={tab} engine={profile?.engine ?? 'mysql'} key={JSON.stringify(request.filters)} detail={detail} request={request} apply={(filters, rawWhere) => void go({ filters, rawWhere, offset: 0 })} />}
      {error ? <ErrorPanel error={error} /> : (
        <div className="with-inspector" aria-busy={loading}>
          {page && !outOfDate && look !== 'table' && <OtherLook {...{ look, selection }} columns={veil.columns} rows={veil.rows} onSelect={setSelection} hidden={hiddenColumns} engine={profile?.engine ?? 'mysql'} firstRowNumber={from} />}
          {page && !outOfDate && look === 'table' && (
            <Grid tall={tall} columns={veil.columns} rows={veil.rows} personal={veil.kinds} firstRowNumber={from} keyColumns={detail.rowKey} selection={selection} onSelect={setSelection}
              engine={profile?.engine ?? 'mysql'} table={{ schema: tab.schema, name: tab.table }} whole={whole} menu={menu} follow={follow}
              sort={request.sort} setSort={(sort) => void go({ offset: 0, sort })} hidden={hiddenColumns} onHide={setHiddenColumns} changed={changed}
              kept={layout.kept} onKeep={layout.setKept} onMove={moveColumn} onColumns={() => setChoosing(true)}
              trace={profile && canTrace(profile.engine) ? { label: 'Where it is used…', run: (col) => setTracing(columns[col]!.name) } : undefined}
              {...(redis ? {} : { onSummary: (col: number) => { if (canSummarise(columns[col]!.kind, profile?.engine ?? 'mysql')) setSummed(columns[col]!.name); else toast('A column of this type cannot be summarized.') } })}
              onSort={(column) => void go({ offset: 0, sort: request.sort?.column !== column ? { column, descending: false } : request.sort.descending ? null : { column, descending: true } })}
              editing={{
                onUndo: () => { if (history.undo()) return true; if (saves && !pending) void putBack(); return saves > 0 }, onRedo: history.redo, optionsOf: (c) => optionsOf(columns[c]!.type),
                canEdit, onEdit: edit, onPaste: (at, block, exact) => (editable ? pasteAt(at, block, exact) : toast(why, 'bad')),
                isDirty: (r, c) => (r < loaded.length ? edits[r]?.[columns[c]!.name] !== undefined : added[r - loaded.length]?.[columns[c]!.name] !== undefined),
                rowState: (r) => (deleted.has(r) ? 'deleted' : r >= loaded.length ? 'new' : null),
              }} />
          )}
          {summed !== null && columns.some((c) => c.name === summed) && (
            <ColumnPanel personal={veil.kinds?.[columns.findIndex((c) => c.name === summed)] ?? null} column={columns.find((c) => c.name === summed)!} load={countColumn} stop={() => void api.cancel(tab.connectionId, counting.current).catch(() => {})}
              of={filters ? ' that pass the filter' : ''} onFilter={(value) => void filterBy(value === null ? 'is null' : '=', summed, value ?? '')} onClose={() => setSummed(null)} />
          )}
          {inspect && !(focus && columns[focus.col]) && <NothingPicked onClose={() => setInspect(false)} />}
          {inspect && focus && columns[focus.col] && (
            <Inspector columns={veil.columns} row={veil.rows[focus.row]} col={focus.col} onPick={(col) => setSelection({ anchor: { row: focus.row, col }, focus: { row: focus.row, col } })} onClose={() => setInspect(false)}
              canEdit={(col) => canEdit(focus.row, col)} onChange={(col, value) => edit(focus.row, col, value)}
              load={whole?.(focus.row)} />
          )}
        </div>
      )}
      {choosing && <ColumnsDialog of={{ ...layout, move: moveColumn, reset: () => { setSelection(null); layout.reset() } }} keys={detail.rowKey} onClose={() => setChoosing(false)} />}
      {replacing !== null && profile && <ReplaceDialog first={replacing} engine={profile.engine} detail={detail} rows={rows} canEdit={canEdit} filtered={filters > 0} total={total ?? (filters ? null : estimate ?? null)} onHere={replaceHere} onEverywhere={replaceEverywhere} onClean={cleanable(detail, profile.engine).length ? () => clean('') : undefined} onClose={() => setReplacing(null)} />}
      {near && profile && <NearDialog profile={profile} database={database} detail={detail} request={request} {...near} onClose={() => setNear(null)} />}
      {past && profile && <HistoryDialog profile={profile} database={tab.database} schema={tab.schema} table={tab.table} row={past} onClose={() => setPast(null)} />}
      {cleaning !== null && profile && <CleanDialog first={cleaning} connection={tab.connectionId} database={database} engine={profile.engine} detail={detail} request={request} onClose={() => setCleaning(null)}
        onRehearse={(sql) => { setCleaning(null); setState({ rehearsing: { connection: tab.connectionId, database, sql } }) }} />}
      {sheeting && <SheetDialog name={tab.table} onSend={(place, replace) => void exporter.send(tab.connectionId, database, { source: { browse: request }, place, replace, ...sheeting })} onCopy={() => copyValues({ columns, rows: sheeting.personal ? madeUp(columns, loaded, tab.table) : loaded, hidden: new Set(), selection: null, engine: profile?.engine ?? 'mysql' }, 'names')} onClose={() => setSheeting(null)} />}
      {combining && <CombineDialog from={{ connectionId: tab.connectionId, database, source: { browse: request }, name: tab.table }} onClose={() => setCombining(false)} />}
      {tracing !== null && profile && <LineageDialog profile={profile} database={tab.database} about={{ schema: tab.schema, table: tab.table, column: tracing }} onClose={() => setTracing(null)} />}
      {importing && profile && <ImportDialog schema={tab.schema} table={redis ? (/^[^*]*:(?=\*$)/.exec(tab.table)?.[0] ?? '') : tab.table} database={database} detail={redis ? null : detail} profile={profile} first={importing} onClose={() => setImporting(null)} onDone={() => { setTotal(null); void go({}) }} />}
      {pending > 0 && (
        <div className="savebar" role="status">
          <span>{pending} unsaved</span>
          <button onClick={discard} disabled={saving}>Discard</button>
          <button className="primary" onClick={() => void save()} disabled={saving}>{saving ? 'Saving' : 'Review and save'}</button>
        </div>
      )}
      {seenOpen && (every !== null || seen.length > 0) && (
        <section className="seen-changes" aria-label="What changed">
          <header>
            <strong>What changed</strong>
            <span className="muted">{detail.rowKey.length === 0 ? `This table has no key, so its ${noun}s cannot be told apart.` : seen.length === 0 ? 'Nothing yet. Each change of these rows is listed here as it is seen.' : `${formatCount(seen.length)}${seen.length === WATCH_LIMIT ? ' latest' : ''}, newest first`}</span>
            <span className="grow" />
            <button className="link" disabled={!seen.length} onClick={() => { void navigator.clipboard.writeText(seen.map((c) => `${new Date(c.at).toLocaleTimeString()}\t${c.kind}\t${c.key}\t${c.cells.map((x) => `${x.column}: ${x.before} to ${x.after}`).join('; ')}`).join('\n')); toast('Copied') }}>Copy</button>
            <button className="link" disabled={!seen.length} onClick={() => setSeen([])}>Clear</button>
          </header>
          <ul>
            {seen.map((c, i) => (
              <li key={`${c.at}:${i}`}>
                <time>{new Date(c.at).toLocaleTimeString()}</time>
                <span className={`seen-kind ${c.kind}`}>{c.kind === 'new' ? 'New' : c.kind === 'changed' ? 'Changed' : 'Left'}</span>
                <code>{c.key}</code>
                <span>{c.kind === 'left' ? 'no longer among these rows' : c.cells.map((x) => `${x.column}: ${x.before} to ${x.after}`).join(', ')}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="statusbar">
        <button className="icon-button" aria-label="Previous page" disabled={request.offset === 0 || loading} onClick={() => void go({ offset: Math.max(0, request.offset - request.limit) })}><Icon name="chevron" className="flip" /></button>
        <span>{loaded.length ? `${formatCount(from)} to ${formatCount(to)}` : `No ${noun}s`}{total !== null ? ` of ${formatCount(Number(total))}` : !filters && estimate ? ` of about ${formatCount(estimate)}` : ''}</span>
        <button className="icon-button" aria-label="Next page" disabled={!page?.hasMore || loading} onClick={() => void go({ offset: request.offset + request.limit })}><Icon name="chevron" /></button>
        {total === null && loaded.length > 0 && <button className="link" onClick={() => void count()}>Count exactly</button>}
        {page && <span className="muted">{formatDuration(page.result.durationMs)}</span>}
        {hiddenColumns.size > 0 && <button className="link" onClick={() => setHiddenColumns(new Set())}>Show {hiddenColumns.size} hidden</button>}
        <SelectionSummary hidden={hiddenColumns} columns={veil.columns} rows={veil.rows} selection={selection} />
        {page?.note && <span className="muted">{page.note}</span>}
        <span className="grow" />
        {(every !== null || seen.length > 0) && <button className="quiet" aria-pressed={seenOpen} title="List each row that came, changed or left while the rows are read again" onClick={() => setSeenOpen(!seenOpen)}>{seen.length ? `${formatCount(seen.length)} ${seen.length === 1 ? 'change' : 'changes'}` : 'Changes'}</button>}
        <RepeatButton every={every} setEvery={setEvery} waits={pending > 0 ? 'Waits until your changes are saved' : null} title="Read these rows again every few seconds, and mark what changed" />
        <ExportStatus rows={exporter.running} stop={exporter.stop} />
        <LookButton look={look} onLook={setLook} tall={tall} onTall={setTall} onColumns={() => setChoosing(true)} />
        <CopyMenu {...{ selection, whole }} columns={veil.columns} rows={veil.rows} hidden={hiddenColumns} engine={profile?.engine ?? 'mysql'} keyColumns={detail.rowKey} table={{ schema: tab.schema, name: tab.table }} />
        <ExportMenu engine={profile?.engine} disabled={exporter.running !== null} onPick={(format, personal) => void exporter.start(tab.connectionId, database, { format, ...(personal ? { personal: true } : {}), source: { browse: request }, suggestedName: tab.table })} onSheet={(personal) => setSheeting(personal ? { personal } : {})} onCombine={() => setCombining(true)} />
        <button className="quiet" aria-pressed={inspect} onClick={() => setInspect(!inspect)}><Icon name="panel" />Value</button>
      </div>
    </>
  )
}

function FilterBar({ tab, detail, request, apply, engine }: { tab: Tab; engine: Engine; detail: TableDetail; request: BrowseRequest; apply: (filters: ColumnFilter[], raw: string) => void }): ReactElement {
  const blank = (): ColumnFilter => ({ column: detail.columns[0]?.name ?? '', op: '=', value: '' })
  const [filters, setFilters] = useState<ColumnFilter[]>(request.filters.length ? request.filters : [blank()])
  const [raw, setRaw] = useState(request.rawWhere)
  const [writing, setWriting] = useState(false)
  const condition = useRef<HTMLInputElement>(null)
  /** Turns the words in the field into a condition, which is only used after Apply. */
  const write = async (): Promise<void> => {
    if (!raw.trim()) { condition.current?.focus(); return toast('Type what you want to see first, such as: large orders from last month') }
    setWriting(true)
    try {
      if (!(await api.assistant()).ready) return toast('Set up Ask AI first. You find it above a query.')
      const answer = await api.askAssistant(tab.connectionId, { id: crypto.randomUUID(), database: catalogDatabase(tab.connectionId, tab.database), turns: [{ role: 'user', text: filterQuestion(raw, `${detail.schema}.${detail.name}`, engine) }], sql: '', error: '', extra: '', direct: true })
      const found = filterFrom(answer)
      if (found) setRaw(found)
      else toast(answer.slice(0, 300), 'bad')
    } catch (error) {
      toast(errorInfo(error).message, 'bad')
    } finally {
      setWriting(false)
    }
  }
  const change = (i: number, part: Partial<ColumnFilter>): void => setFilters(filters.map((f, n) => (n === i ? { ...f, ...part } : f)))
  const needsValue = (f: ColumnFilter): boolean => f.op !== 'is null' && f.op !== 'is not null'
  // An untouched row means "no filter", but text columns can be compared with an empty value.
  const used = filters.filter((f, i) => !needsValue(f) || f.value !== '' || (request.filters[i] !== undefined && f.op === '='))
  return (
    <form className="filters" onSubmit={(e) => { e.preventDefault(); apply(used, raw) }}>
      {filters.map((f, i) => (
        <div key={i}>
          <select aria-label="Column" value={f.column} onChange={(e) => change(i, { column: e.target.value })}>{detail.columns.map((c) => <option key={c.name}>{c.name}</option>)}</select>
          <select aria-label="Condition" value={f.op} onChange={(e) => change(i, { op: e.target.value as FilterOp })}>{(engine === 'cassandra' ? CQL_OPS : OPS).map((o) => <option key={o}>{o}</option>)}</select>
          {needsValue(f) && <input aria-label="Value" autoFocus={i === filters.length - 1} value={f.value} placeholder={f.op === 'in' ? '1, 2, 3' : ''} onChange={(e) => change(i, { value: e.target.value })} />}
          <button type="button" className="icon-button" aria-label="Remove this filter" onClick={() => setFilters(filters.length > 1 ? filters.filter((_, n) => n !== i) : [blank()])}><Icon name="close" /></button>
        </div>
      ))}
      <div>
        <label className="raw"><span className="muted">{engine === 'redis' ? 'Keys like' : engine === 'mongodb' ? 'Filter' : engine === 'elastic' ? 'Query' : engine === 'couch' ? 'Selector' : engine === 'qdrant' ? 'Filter' : engine === 'firestore' ? 'Condition' : 'WHERE'}</span><input aria-label={engine === 'redis' ? 'Key pattern' : engine === 'mongodb' ? 'MongoDB filter' : engine === 'elastic' ? 'Elasticsearch query' : engine === 'couch' ? 'Selector' : engine === 'qdrant' ? 'Filter' : engine === 'firestore' ? 'Firestore condition' : 'SQL condition'} ref={condition} value={raw} disabled={writing} placeholder={engine === 'redis' ? 'Optional pattern, such as user:4* or *session*' : engine === 'mongodb' ? 'Optional MongoDB filter, such as { "address.city": "Pune", total: { $gt: 100 } }' : engine === 'elastic' ? 'Optional, such as status:paid AND total:>100, or { "match": { "city": "Pune" } }' : engine === 'neo4j' ? `Optional condition, such as ${detail.schema === 'relationships' ? 'r.since > 2020' : 'n.age > 30'}` : engine === 'firestore' ? 'Optional, such as where("total", ">", 100).where("status", "==", "paid")' : engine === 'qdrant' ? 'Optional filter, such as { "must": [{ "key": "total", "range": { "gt": 100 } }] }' : engine === 'couch' ? 'Optional selector, such as { "total": { "$gt": 100 } }' : engine === 'influx' ? "Optional condition, such as room = 'kitchen' AND time > now() - 1h" : engine === 'cassandra' ? "Optional condition, such as total > 100 AND status = 'paid'" : engine === 'cosmos' ? 'Optional condition, such as c.total > 100 AND c.status = "paid"' : engine === 'dynamo' ? `Optional condition, such as "customer" = 'Asha' AND "total" > 100` : "Optional SQL condition, such as total > 100 AND status <> 'paid'"} onChange={(e) => setRaw(e.target.value)} /></label>
        {engine !== 'redis' && <button type="button" className="quiet" disabled={writing} title="Type what you want to see in plain words, and this turns it into a condition" onClick={() => void write()}>{writing ? <span className="spinner" /> : <Icon name="spark" />}Write with AI</button>}
      </div>
      <div>
        <button type="submit" className="primary">Apply</button>
        <button type="button" className="quiet" onClick={() => setFilters([...filters, blank()])}><Icon name="plus" size={13} />Add condition</button>
        <button type="button" className="quiet" onClick={() => { setFilters([blank()]); setRaw(''); apply([], '') }}>Clear</button>
      </div>
    </form>
  )
}

function Structure({ tab, detail }: { tab: Tab; detail: TableDetail }): ReactElement {
  const profile = useApp((s) => s.profiles.find((p) => p.id === tab.connectionId))
  const [changing, setChanging] = useState(false)
  const sql = isSql(profile?.engine)
  const keys = isRelational(profile?.engine)
  return (
    <div className="structure">
      {profile?.engine === 'redis' && <p className="muted">{isHashTable(detail) ? 'Every key looked at here is a hash, so each field has a column.' : 'These keys hold different kinds of values, or are not hashes, so each shows its whole value.'}</p>}
      {profile?.engine === 'elastic' && <p className="muted">These come from the mapping, and from the documents that were looked at. “text, keyword” is searched by its words, and sorted and grouped as a whole. A field can be added to a mapping, but its type cannot change.</p>}
      {profile?.engine === 'neo4j' && <p className="muted">{detail.schema === 'relationships' ? 'Relationships' : 'Nodes'} have no fixed properties. These were found in a sample of them. New ones can be set with a query, such as SET {detail.schema === 'relationships' ? 'r' : 'n'}.name = 'value'.</p>}
      {profile?.engine === 'firestore' && <p className="muted">Documents have no fixed fields. These were found in a sample of them. A sort by a field leaves out the documents that do not have it.</p>}
      {profile?.engine === 'kafka' && <p className="muted">Every message has these columns. What is inside a JSON value is written as value.total in a query. A message can be added, but never changed.</p>}
      {profile?.engine === 'qdrant' && <p className="muted">Points have no fixed fields. These were found in a sample of them. To sort by a field, it needs an index. “Contains” finds whole words.</p>}
      {profile?.engine === 'couch' && <p className="muted">Documents have no fixed fields. These were found in a sample of them. To sort by a field, it needs an index.</p>}
      {profile?.engine === 'influx' && <p className="muted">A point is known by its time and its tags. Tags are texts that points are found by, and fields hold what was measured. New ones appear when a point with them is written.</p>}
      {profile?.engine === 'cosmos' && <p className="muted">Items have no fixed fields. These were found in a sample of them, and each item can have its own. A sort by a field leaves out the items that do not have it.</p>}
      {profile?.engine === 'dynamo' && <p className="muted">Only the key of a table is fixed. The other columns were found in a sample of its items, and each item can have its own.</p>}
      {profile?.engine === 'mongodb' && <p className="muted">Documents have no fixed fields. These were found in a sample of them.</p>}
      {detail.kind === 'table' && profile && !profile.readOnly && sql && !athenaOf(profile) && (
        <button className="change" onClick={() => { if (!keepEditsFirst(tab.connectionId, tab.schema, tab.table)) setChanging(true) }}>Change structure</button>
      )}
      {changing && profile && (
        <Designer target={{ profile, database: tab.database, schema: tab.schema, detail }} onClose={() => setChanging(false)}
          onDone={(name) => { setChanging(false); void tableChanged(tab.connectionId, tab.database, tab.schema, tab.table, name, 'structure') }} />
      )}
      <h3>{sql || profile?.engine === 'cassandra' || profile?.engine === 'dynamo' || profile?.engine === 'cosmos' || profile?.engine === 'influx' || profile?.engine === 'kafka' ? 'Columns' : profile?.engine === 'neo4j' ? 'Properties' : 'Fields'}</h3>
      <table>
        <thead><tr><th>Name</th><th>Type</th><th>Null</th><th>Default</th><th>Notes</th></tr></thead>
        <tbody>
          {detail.columns.map((c) => (
            <tr key={c.name}>
              <td>{c.primaryKey && <Icon name="key" size={12} />} {c.name}</td>
              <td className="mono">{c.type}</td>
              <td>{c.nullable ? 'Yes' : 'No'}</td>
              <td className="mono">{c.default ?? ''}</td>
              <td>{[c.autoIncrement && (sql ? 'Automatic number' : 'Made automatically'), c.generated && profile?.engine !== 'cassandra' && 'Generated', c.comment].filter(Boolean).join('. ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {profile?.engine !== 'redis' && profile?.engine !== 'elastic' && profile?.engine !== 'influx' && profile?.engine !== 'kafka' && <h3>{profile?.engine === 'cassandra' || profile?.engine === 'dynamo' || profile?.engine === 'cosmos' ? 'Keys and indexes' : 'Indexes'}</h3>}
      {profile?.engine === 'redis' || profile?.engine === 'elastic' || profile?.engine === 'influx' || profile?.engine === 'kafka' ? null : detail.indexes.length ? (
        <table>
          <thead><tr><th>Name</th><th>Columns</th><th>Unique</th><th>Method</th></tr></thead>
          <tbody>{detail.indexes.map((i) => <tr key={i.name}><td>{i.name}</td><td className="mono">{i.columns.join(', ')}</td><td>{i.unique ? 'Yes' : 'No'}</td><td>{i.method}</td></tr>)}</tbody>
        </table>
      ) : <p className="muted">No indexes.</p>}
      {keys && <h3>Foreign keys</h3>}
      {!keys ? null : detail.foreignKeys.length ? (
        <table>
          <thead><tr><th>Name</th><th>Columns</th><th>References</th><th>On update</th><th>On delete</th></tr></thead>
          <tbody>
            {detail.foreignKeys.map((f) => (
              <tr key={f.name}>
                <td>{f.name}</td><td className="mono">{f.columns.join(', ')}</td>
                <td><button className="link mono" onClick={() => openTable(tab.connectionId, tab.database === tab.schema ? f.refSchema : tab.database, f.refSchema, f.refTable)}>{f.refTable}</button> <span className="mono">({f.refColumns.join(', ')})</span></td>
                <td>{f.onUpdate}</td><td>{f.onDelete}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : <p className="muted">No foreign keys.</p>}
      {detail.checks && <h3>Check constraints</h3>}
      {!detail.checks ? null : detail.checks.length ? (
        <table>
          <thead><tr><th>Name</th><th>Every row keeps</th></tr></thead>
          <tbody>{detail.checks.map((c, i) => <tr key={i}><td>{c.name || <span className="muted">No name</span>}</td><td className="mono wrap"><Sql className="plain" engine={profile?.engine} text={c.sql} /></td></tr>)}</tbody>
        </table>
      ) : <p className="muted">No check constraints.</p>}
      {detail.referencedBy.length > 0 && (
        <>
          <h3>Referenced by</h3>
          <table>
            <thead><tr><th>Table</th><th>Columns</th><th>Points at</th></tr></thead>
            <tbody>{detail.referencedBy.map((k, i) => (
              <tr key={i}>
                <td><button className="link mono" onClick={() => openTable(tab.connectionId, tab.database === tab.schema ? k.schema : tab.database, k.schema, k.table)}>{k.table}</button></td>
                <td className="mono">{k.columns.join(', ')}</td><td className="mono">{k.refColumns.join(', ')}</td>
              </tr>
            ))}</tbody>
          </table>
        </>
      )}
    </div>
  )
}

function Definition({ tab, database, detail, engine }: { engine: Engine | undefined; tab: Tab; database: string; detail: TableDetail }): ReactElement {
  const [sql, setSql] = useState<string | null>(null)
  const [error, setError] = useState<DbErrorInfo | null>(null)
  useEffect(() => {
    api.definition(tab.connectionId, database, tab.schema, { name: tab.table, kind: detail.kind }).then(setSql, (e: unknown) => setError(errorInfo(e)))
  }, [tab, database, detail])
  if (error) return <ErrorPanel error={error} />
  return (
    <div className="definition">
      <button onClick={() => { void api.copy(sql ?? ''); toast('Copied') }} disabled={!sql}>Copy</button>
      <pre><Sql className="plain" engine={engine} text={sql ?? ''} /></pre>
    </div>
  )
}

