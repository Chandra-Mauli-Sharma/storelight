import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { formatBlock, updateStatements, valueList, type Block, type CopyFormat } from '../../shared/copy'
import { canCopyAs, COPY_AS, COPY_GROUPS, COPY_OPTIONS, optionsFor, writeAs, type CopyAs, type CopyOptions, type CopyPlace } from '../../shared/copyAs'
import { isClipped, isSql, type Cell, type Engine, type ResultColumn } from '../../shared/types'
import { formatCount } from './actions'
import { Modal } from './dialogs'
import type { CellRef } from './Grid'
import { Icon } from './icons'
import { ContextMenu, heightOf, type MenuItem } from './menu'
import { api, errorInfo } from './request'
import { copyTools, inputOf, PluginMenu, PluginView, runTool, type PluginTool } from './plugins'
import { attempt, toast } from './state'

/** What a grid shows, and what is selected in it. */
export interface Copyable {
  columns: ResultColumn[]
  rows: Cell[][]
  /** By columnKey. */
  hidden: ReadonlySet<string>
  selection: { anchor: CellRef; focus: CellRef } | null
  engine: Engine
  keyColumns?: string[] | undefined
  table?: { schema: string; name: string } | undefined
  whole?: ((row: number) => ((column: number) => Promise<string>) | undefined) | undefined
}

/** Large values are read again one by one, so not very many of them. */
const MOST_WHOLE = 50

/** The rows, with the picked values that came shortened read in full where that is possible. */
export async function wholeRows(rows: Cell[][], first: number, picked: number[], whole: Copyable['whole']): Promise<Cell[][]> {
  const short = rows.flatMap((r, i) => picked.filter((c) => isClipped(r[c])).map((c) => ({ i, c })))
  if (!short.length || !whole || short.length > MOST_WHOLE) return rows
  const out = rows.map((r) => [...r])
  for (const { i, c } of short) {
    const value = await whole(first + i)?.(c)
    if (value !== undefined) out[i]![c] = value
  }
  return out
}

export function say(block: Block, names: boolean, shortened: boolean): void {
  if (shortened) return toast('Copied, but very large values were shortened. Export to get them in full.')
  const [rows, columns] = [block.rows.length, block.columns.length]
  toast(rows === 1 && columns === 1 ? `Copied${names ? ' with its name' : ''}` : `Copied ${formatCount(rows)} ${rows === 1 ? 'row' : 'rows'}${columns > 1 ? ` of ${columns} columns` : ''}${names ? ', with names' : ''}`)
}

const boundsOf = ({ selection, rows, columns }: Copyable): { top: number; bottom: number; left: number; right: number } => (selection
  ? { top: Math.min(selection.anchor.row, selection.focus.row), bottom: Math.max(selection.anchor.row, selection.focus.row), left: Math.min(selection.anchor.col, selection.focus.col), right: Math.max(selection.anchor.col, selection.focus.col) }
  : { top: 0, bottom: rows.length - 1, left: 0, right: columns.length - 1 })

/** The columns that a copy takes, by their place. */
const shownIn = (from: Copyable): number[] => {
  const { left, right } = boundsOf(from)
  return from.columns.map((_, i) => i).filter((i) => i >= left && i <= right && (left === right || !from.hidden.has(`${i}:${from.columns[i]!.name}`)))
}
const keysOf = ({ keyColumns = [], columns }: Copyable, rows: Cell[][]): CopyPlace['keys'] => {
  const at = keyColumns.map((name) => columns.findIndex((c) => c.name === name))
  return at.includes(-1) ? [] : at.map((i) => ({ column: columns[i]!, cells: rows.map((r) => r[i] ?? null) }))
}
/** What is selected, or everything when nothing is. With `most`, only the first rows, as they are. */
async function blockOf(from: Copyable, most?: number): Promise<{ block: Block; keys: CopyPlace['keys'] }> {
  const { top, bottom } = boundsOf(from)
  const shown = shownIn(from)
  const picked = from.rows.slice(top, most ? Math.min(bottom + 1, top + most) : bottom + 1)
  const rows = most ? picked : await wholeRows(picked, top, shown, from.whole)
  return { block: { columns: shown.map((i) => from.columns[i]!), rows: rows.map((r) => shown.map((i) => r[i] ?? null)) }, keys: keysOf(from, rows) }
}

export async function copyValues(from: Copyable, format: CopyFormat): Promise<void> {
  const { engine, table = null } = from
  await attempt(async () => {
    const { block, keys } = await blockOf(from)
    if (format === 'updates') await api.copy(updateStatements(block, keys, table!, engine))
    else {
      const { text, html } = formatBlock(block, format, engine, table)
      await api.copy(text, html ?? undefined)
    }
    say(block, format === 'names', block.rows.some((r) => r.some(isClipped)))
  })
}

async function copyWith(from: Copyable, tool: PluginTool): Promise<void> {
  await attempt(async () => {
    const { block } = await blockOf(from)
    await api.copy(await runTool(tool, inputOf({ ...block, engine: from.engine, table: from.table ?? null })))
    say(block, false, block.rows.some((r) => r.some(isClipped)))
  })
}

async function copyList(from: Copyable, col: number): Promise<void> {
  const { top, bottom } = boundsOf(from)
  await attempt(async () => {
    const rows = await wholeRows(from.rows.slice(top, bottom + 1), top, [col], from.whole)
    const { text, count } = valueList(rows.map((r) => r[col]), from.columns[col]!, from.engine)
    await api.copy(text)
    toast(count ? `Copied ${formatCount(count)} different ${count === 1 ? 'value' : 'values'}` : 'Copied an empty list. Every value here is NULL.')
  })
}

function insertsOf(engine: Engine): string {
  return engine === 'mongodb' ? 'Copy as insertMany' : engine === 'elastic' ? 'Copy as a _bulk request' : engine === 'firestore' ? 'Copy as commands that add them' : engine === 'neo4j' ? 'Copy as Cypher that creates them' : engine === 'kafka' ? 'Copy as INSERT statements' : engine === 'qdrant' ? 'Copy as a request that adds them' : engine === 'couch' ? 'Copy as a _bulk_docs request' : engine === 'influx' ? 'Copy as line protocol' : engine === 'cassandra' ? 'Copy as CQL inserts' : engine === 'dynamo' ? 'Copy as PartiQL inserts' : 'Copy as SQL inserts'
}

/** The ways to copy, for a menu. `now` copies through the grid, which keeps NULL for a paste into another one. */
export function copyItems(from: Copyable, col: number | null, more: () => void, now?: (names: boolean) => void): MenuItem[] {
  const { engine, columns, table = null } = from
  const as = (label: string, format: CopyFormat): MenuItem => ({ label, run: () => void copyValues(from, format) })
  const updates = canCopyAs('updates', { columns: shownIn(from).map((i) => columns[i]!) }, { engine, table, keys: keysOf(from, []) })
  return [
    { label: 'Copy', run: () => (now ? now(false) : void copyValues(from, 'plain')) },
    { label: 'Copy with column names', run: () => (now ? now(true) : void copyValues(from, 'names')) },
    ...(col !== null && columns[col] && engine !== 'redis' ? [{ label: isSql(engine) || engine === 'cassandra' || engine === 'dynamo' || engine === 'cosmos' || engine === 'influx' ? 'Copy as a list for IN (…)' : 'Copy as a list', run: () => void copyList(from, col) }] : []),
    as('Copy as CSV', 'csv'), as('Copy as JSON', 'json'),
    ...(engine === 'redis' ? [] : [as(insertsOf(engine), 'sql')]), ...(updates ? [as('Copy as SQL updates', 'updates')] : []),
    as('Copy as a Markdown table', 'markdown'),
    ...copyTools().map((tool) => ({ label: `Copy as ${tool.name}`, run: () => void copyWith(from, tool) })),
    { label: 'More ways to copy…', run: more },
  ]
}

const SAMPLE = 25
const remembered = (): { format: CopyAs; options: CopyOptions } => {
  try {
    const { format, options } = JSON.parse(localStorage.getItem('copy-as') ?? '{}') as { format?: CopyAs; options?: Partial<CopyOptions> }
    return { format: format && format in COPY_AS ? format : 'text', options: { ...COPY_OPTIONS, ...options } }
  } catch {
    return { format: 'text', options: COPY_OPTIONS }
  }
}

/** Every format, with how the rows look in it. */
export function CopyAsDialog({ from, onClose }: { from: Copyable; onClose: () => void }): ReactElement {
  const { engine, table = null } = from
  const [sample, setSample] = useState<{ block: Block; keys: CopyPlace['keys'] } | null>(null)
  useEffect(() => { void blockOf(from, SAMPLE).then(setSample) }, [])
  const [{ format: wanted, options }, setChoice] = useState(remembered)
  const [busy, setBusy] = useState(false)
  const { top, bottom } = boundsOf(from)
  const [rows, columns] = [bottom - top + 1, shownIn(from).length]
  const can = (f: CopyAs): boolean => sample !== null && canCopyAs(f, sample.block, { engine, table, keys: sample.keys })
  const format = !sample || can(wanted) ? wanted : 'text'
  const change = (next: Partial<CopyOptions>): void => setChoice({ format, options: { ...options, ...next } })
  const label = (f: CopyAs): string => (f === 'sql' ? insertsOf(engine).replace(/^Copy as (?:a )?/, '') : f === 'list' && !isSql(engine) ? 'List' : COPY_AS[f])
  const { text, problem } = useMemo(() => {
    if (!sample) return { text: '', problem: false }
    try { return { text: writeAs(sample.block, format, options, { engine, table, keys: sample.keys }), problem: false } } catch (e) { return { text: errorInfo(e).message, problem: true } }
  }, [sample, format, options])
  const copy = async (): Promise<void> => {
    setBusy(true)
    const done = await attempt(async () => {
      const { block, keys } = await blockOf(from)
      const out = writeAs(block, format, options, { engine, table, keys })
      await api.copy(out, format === 'html' ? out : undefined)
      say(block, false, block.rows.some((r) => r.some(isClipped)))
      return true
    })
    setBusy(false)
    if (!done) return
    localStorage.setItem('copy-as', JSON.stringify({ format, options }))
    onClose()
  }
  const has = optionsFor(format)
  return (
    <Modal title="Copy as" width={820} onClose={onClose} footer={<>
      <span className="muted grow">{formatCount(rows)} {rows === 1 ? 'row' : 'rows'} of {columns} {columns === 1 ? 'column' : 'columns'}</span>
      <button onClick={onClose}>Cancel</button>
      <button className="primary" disabled={busy || !sample || problem} onClick={() => void copy()}>{busy ? 'Copying' : 'Copy'}</button>
    </>}>
      <div className="copy-as">
        <div className="copy-formats" role="radiogroup" aria-label="Format" onKeyDown={(e) => {
          const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
          if (!step) return
          e.preventDefault()
          const all = [...e.currentTarget.querySelectorAll('button')]
          const next = all[(all.indexOf(document.activeElement as HTMLButtonElement) + step + all.length) % all.length]
          next?.focus()
          next?.click()
        }}>
          {COPY_GROUPS.map(([group, all]) => [group, all.filter(can)] as const).filter(([, all]) => all.length).map(([group, all]) => (
            <div key={group}><h3>{group}</h3>{all.map((f) => <button key={f} role="radio" aria-checked={f === format} tabIndex={f === format ? 0 : -1} onClick={() => setChoice({ format: f, options })}>{label(f)}</button>)}</div>
          ))}
        </div>
        <div className="copy-look">
          <div className="copy-options">
            {has.includes('names') && <label className="check"><input type="checkbox" checked={options.names} onChange={(e) => change({ names: e.target.checked })} />Column names</label>}
            {has.includes('separator') && <label className="chart-pick"><span className="muted">Separator</span><select value={options.separator} onChange={(e) => change({ separator: e.target.value as CopyOptions['separator'] })}><option value=",">Comma</option><option value=";">Semicolon</option><option value="|">Bar</option><option value={'\t'}>Tab</option></select></label>}
            {has.includes('nulls') && <label className="chart-pick"><span className="muted">NULL as</span><input value={options.nulls} placeholder="Nothing" maxLength={20} onChange={(e) => change({ nulls: e.target.value })} /></label>}
            {!has.length && <span className="muted">{format === 'select' ? 'Put it in WITH … AS ( ) to join it with your tables.' : format === 'updates' || format === 'deletes' ? 'Rows are found by the key of the table.' : ''}</span>}
          </div>
          <pre tabIndex={0} aria-label="Preview" data-problem={problem ? '' : undefined}>{text.slice(0, 20_000)}{rows > SAMPLE && !problem ? `\n\n… and ${formatCount(rows - SAMPLE)} more ${rows - SAMPLE === 1 ? 'row' : 'rows'}` : ''}</pre>
        </div>
      </div>
    </Modal>
  )
}

/** Copies the selection from below a table, or every row that is shown when only one cell is selected. */
export function CopyMenu(from: Copyable): ReactElement {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const [more, setMore] = useState(false)
  const [view, setView] = useState<{ name: string; html: string } | null>(null)
  const { selection, rows } = from
  const block = selection && (selection.anchor.row !== selection.focus.row || selection.anchor.col !== selection.focus.col)
  const what = { ...from, selection: block ? selection : null }
  const items = copyItems(what, block && selection.anchor.col === selection.focus.col ? selection.focus.col : null, () => setMore(true))
  return (
    <>
      <button className="quiet" disabled={!rows.length} aria-haspopup="menu" title={block ? 'Copy what is selected' : `Copy the ${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'} shown`}
        onClick={(e) => { const box = e.currentTarget.getBoundingClientRect(); setAt({ x: box.left, y: box.top - heightOf(items) }) }}><Icon name="copy" />Copy</button>
      {at && <ContextMenu x={at.x} y={at.y} close={() => setAt(null)} items={items} />}
      {more && <CopyAsDialog from={what} onClose={() => setMore(false)} />}
      <PluginMenu kind="show" above disabled={!rows.length} title={block ? 'Look at what is selected with a plugin' : 'Look at these rows with a plugin'} onPick={async (tool) => {
        const { block: picked } = await blockOf(what)
        setView({ name: tool.name, html: await runTool(tool, inputOf({ ...picked, engine: from.engine, table: from.table ?? null })) })
      }} />
      {view && <PluginView {...view} onClose={() => setView(null)} />}
    </>
  )
}
