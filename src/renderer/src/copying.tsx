import { useState, type ReactElement } from 'react'
import { formatBlock, updateStatements, valueList, type Block, type CopyFormat } from '../../shared/copy'
import { hasLinks, isClipped, isSql, type Cell, type Engine, type ResultColumn } from '../../shared/types'
import { formatCount } from './actions'
import type { CellRef } from './Grid'
import { Icon } from './icons'
import { ContextMenu, type MenuItem } from './menu'
import { api } from './request'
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

/** Copies what is selected, or everything when nothing is. */
export async function copyValues(from: Copyable, format: CopyFormat): Promise<void> {
  const { columns, hidden, engine, table = null } = from
  const { top, bottom, left, right } = boundsOf(from)
  const shown = columns.map((_, i) => i).filter((i) => i >= left && i <= right && (left === right || !hidden.has(`${i}:${columns[i]!.name}`)))
  await attempt(async () => {
    const rows = await wholeRows(from.rows.slice(top, bottom + 1), top, shown, from.whole)
    const block: Block = { columns: shown.map((i) => columns[i]!), rows: rows.map((r) => shown.map((i) => r[i] ?? null)) }
    if (format === 'updates') {
      const keys = (from.keyColumns ?? []).map((name) => columns.findIndex((c) => c.name === name)).map((i) => ({ column: columns[i]!, cells: rows.map((r) => r[i] ?? null) }))
      await api.copy(updateStatements(block, keys, table!, engine))
    } else {
      const { text, html } = formatBlock(block, format, engine, table)
      await api.copy(text, html ?? undefined)
    }
    say(block, format === 'names', block.rows.some((r) => r.some(isClipped)))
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
  return engine === 'mongodb' ? 'Copy as insertMany' : engine === 'elastic' ? 'Copy as a _bulk request' : engine === 'cassandra' ? 'Copy as CQL inserts' : engine === 'dynamo' ? 'Copy as PartiQL inserts' : 'Copy as SQL inserts'
}

/** The ways to copy, for a menu. `now` copies through the grid, which keeps NULL for a paste into another one. */
export function copyItems(from: Copyable, col: number | null, now?: (names: boolean) => void): MenuItem[] {
  const { engine, columns, keyColumns = [], table } = from
  const { left, right } = boundsOf(from)
  const as = (label: string, format: CopyFormat): MenuItem => ({ label, run: () => void copyValues(from, format) })
  // The rows are found by their key, and something besides it has to be set.
  const updates = hasLinks(engine) && table && keyColumns.length > 0 && keyColumns.every((k) => columns.some((c) => c.name === k)) && columns.some((c, i) => i >= left && i <= right && !keyColumns.includes(c.name) && !from.hidden.has(`${i}:${c.name}`))
  return [
    { label: 'Copy', run: () => (now ? now(false) : void copyValues(from, 'plain')) },
    { label: 'Copy with column names', run: () => (now ? now(true) : void copyValues(from, 'names')) },
    'line',
    ...(col !== null && columns[col] && engine !== 'redis' ? [{ label: isSql(engine) || engine === 'cassandra' || engine === 'dynamo' ? 'Copy as a list for IN (…)' : 'Copy as a list', run: () => void copyList(from, col) }] : []),
    as('Copy as CSV', 'csv'), as('Copy as JSON', 'json'),
    ...(engine === 'redis' ? [] : [as(insertsOf(engine), 'sql')]), ...(updates ? [as('Copy as SQL updates', 'updates')] : []),
    as('Copy as a Markdown table', 'markdown'),
  ]
}

/** Copies the selection from below a table, or every row that is shown when only one cell is selected. */
export function CopyMenu(from: Copyable): ReactElement {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const { selection, rows } = from
  const block = selection && (selection.anchor.row !== selection.focus.row || selection.anchor.col !== selection.focus.col)
  const what = { ...from, selection: block ? selection : null }
  const items = copyItems(what, block && selection.anchor.col === selection.focus.col ? selection.focus.col : null)
  return (
    <>
      <button className="quiet" disabled={!rows.length} aria-haspopup="menu" title={block ? 'Copy what is selected' : `Copy the ${formatCount(rows.length)} ${rows.length === 1 ? 'row' : 'rows'} shown`}
        onClick={(e) => { const box = e.currentTarget.getBoundingClientRect(); setAt({ x: box.left, y: box.top - 14 - items.reduce((sum, i) => sum + (i === 'line' ? 7 : 30), 0) }) }}><Icon name="copy" />Copy</button>
      {at && <ContextMenu x={at.x} y={at.y} close={() => setAt(null)} items={items} />}
    </>
  )
}
