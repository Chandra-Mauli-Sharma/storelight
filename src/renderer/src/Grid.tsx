import { useVirtualizer } from '@tanstack/react-virtual'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactElement } from 'react'
import { pictureIn, pictureUrl } from '../../shared/picture'
import { isClipped, type Cell, type Engine, type ResultColumn, type TableDetail } from '../../shared/types'
import { BLOCK_TYPE, htmlTable, packBlock, plainText, unpackBlock } from '../../shared/copy'
import { columnIds } from '../../shared/columnLayout'
import { readCsv } from '../../shared/csv'
import { readingsOf } from '../../shared/readings'
import { summarise } from '../../shared/summary'
import { cellText } from './actions'
import { CopyAsDialog, copyItems, copyValues, say, type Copyable } from './copying'
import { Icon } from './icons'
import { JsonTree } from './JsonTree'
import { ContextMenu, type MenuItem } from './menu'
import { api } from './request'
import { attempt, toast, useApp } from './state'
import { markPersonal, veilTitle } from './veil'
import type { PersonalKind } from '../../shared/personal'

export interface CellRef {
  row: number
  col: number
}
export interface GridEditing {
  canEdit: (row: number, col: number) => boolean
  isDirty: (row: number, col: number) => boolean
  rowState: (row: number) => 'new' | 'deleted' | 'total' | null
  onEdit: (row: number, col: number, value: string | null) => void
  /** Writes a block of values from the clipboard, starting at a cell. An exact one tells NULL from an empty text. */
  onPaste: (at: CellRef, block: (string | null)[][], exact: boolean) => void
  /** Both say whether there was anything to go back or forward to. */
  onUndo?: () => boolean
  onRedo?: () => boolean
  /** The only values that a column takes, when they are known. */
  optionsOf?: (col: number) => string[] | null
}
interface Props {
  columns: ResultColumn[]
  rows: Cell[][]
  firstRowNumber?: number
  keyColumns?: string[]
  sort?: { column: string; descending: boolean } | null
  onSort?: (column: string) => void
  setSort?: (sort: { column: string; descending: boolean } | null) => void
  editing?: GridEditing
  engine: Engine
  /** The table that copied INSERT statements name. */
  table?: { schema: string; name: string }
  /** Reads values of a row that were too large to come with the others. */
  whole?: ((row: number) => ((column: number) => Promise<string>) | undefined) | undefined
  /** More entries for the menu of a cell. */
  menu?: (at: CellRef) => MenuItem[]
  /** Follows the foreign key in a cell. */
  follow?: (at: CellRef) => (() => void) | null
  /** Columns that are left out of sight, by columnKey. */
  hidden: ReadonlySet<string>
  onHide: (hidden: ReadonlySet<string>) => void
  /** Shows what a column holds. */
  onSummary?: (col: number) => void
  /** Tells where a column comes from, or what uses it. */
  trace?: { label: string; run: (col: number) => void } | undefined
  /** A column that stays at the left from the start. */
  keep?: number
  /** Columns that stay at the left, by columnKey. Without this the grid remembers them itself. */
  kept?: ReadonlySet<string>
  onKeep?: (kept: ReadonlySet<string>) => void
  /** Moves a column to the place of another. */
  onMove?: ((from: number, to: number) => void) | undefined
  /** Opens the list of all columns. */
  onColumns?: () => void
  /** Shows several lines of a long value. */
  tall?: boolean
  /** What each column holds about people, while that is hidden. */
  personal?: (PersonalKind | null)[] | null
  /** Cells that the last run changed, as `row:column`. */
  changed?: ReadonlySet<string>
  selection: { anchor: CellRef; focus: CellRef } | null
  onSelect: (selection: { anchor: CellRef; focus: CellRef } | null) => void
}

type CopyEvent = globalThis.ClipboardEvent & { clipboardData: DataTransfer }
type Selection = { anchor: CellRef; focus: CellRef } | null
export const isBlock = (s: Selection): boolean => s !== null && (s.anchor.row !== s.focus.row || s.anchor.col !== s.focus.col)

/** Counts what is selected, and adds up its numbers, as a spreadsheet does. */
export function SelectionSummary({ columns, rows, selection, hidden }: { columns: ResultColumn[]; rows: Cell[][]; selection: Selection; hidden: ReadonlySet<string> }): ReactElement | null {
  const text = useMemo(() => {
    if (!selection || !isBlock(selection)) return null
    const [top, bottom] = [selection.anchor.row, selection.focus.row].toSorted((a, b) => a - b) as [number, number]
    const [left, right] = [selection.anchor.col, selection.focus.col].toSorted((a, b) => a - b) as [number, number]
    const shown = columns.map((_, i) => i).filter((i) => i >= left && i <= right && !hidden.has(columnKey(columns[i]!, i)))
    return summarise(shown.map((i) => columns[i]!), rows.slice(top, bottom + 1).map((r) => shown.map((i) => r[i] ?? null)))
  }, [columns, rows, selection, hidden])
  return text ? <span className="summary" title={text}>{text}</span> : null
}

/** A result can use one name twice. */
export const columnKey = (column: ResultColumn, index: number): string => `${index}:${column.name}`
const GUTTER = 52
const MOST_FOUND = 10_000
const clamp = (n: number, low: number, high: number): number => Math.max(low, Math.min(high, n))

function initialWidth(column: ResultColumn, index: number, rows: Cell[][], fontSize: number, key = false): number {
  let longest = column.name.length + 4
  for (let i = 0; i < Math.min(rows.length, 60); i++) longest = Math.max(longest, Math.min(cellText(rows[i]![index]).length, 60))
  // A new row, which is the last one, says "default" where it has no value yet.
  if (rows.length && rows.at(-1)![index] === undefined) longest = Math.max(longest, 8)
  // The type is in smaller letters below the name. A long one, such as an enum, is cut off.
  const head = Math.min(column.type?.length ?? 0, 16) * 6.4 + (key ? 40 : 24)
  return clamp(Math.round(Math.max(longest * fontSize * 0.61 + 22, head)), 72, 380)
}

export function Grid({ columns, rows, firstRowNumber = 1, keyColumns = [], sort, onSort, setSort, editing, trace, engine, table, whole, menu, follow, selection, onSelect, hidden, onHide, onSummary, changed, tall = false, keep, kept: keptOutside, onKeep, onMove, onColumns, personal }: Props): ReactElement {
  const fontSize = useApp((s) => s.settings.fontSize)
  const compactRows = useApp((s) => s.settings.compactRows)
  const rowHeight = tall ? Math.round(fontSize * 1.45) * 4 + 10 : fontSize + (compactRows ? 8 : 14)
  const typed = columns.some((c) => c.type)
  const headHeight = typed ? fontSize + 29 : fontSize + (compactRows ? 12 : 18)
  const scroller = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)
  /** A column on its way to another place, and the one it is over. */
  const [dragged, setDragged] = useState<number | null>(null)
  const [over, setOver] = useState<number | null>(null)
  const sizing = useRef(false)
  const [editor, setEditor] = useState<(CellRef & { value: string }) | null>(null)
  const [context, setContext] = useState<{ x: number; y: number; at: CellRef } | null>(null)
  /** Widths that were chosen. They go along when a column moves. */
  const [resized, setResized] = useState<Record<string, number>>({})
  const ids = useMemo(() => columnIds(columns), [columns])

  const signature = columns.map((c) => c.name).join('\0')
  // Widths come from the first page of a result and then stay put.
  const grown = useRef<{ of: string; widths: number[] }>({ of: '', widths: [] })
  // Other rows of the same columns can make a column wider, but never narrower, so that nothing jumps about.
  const base = useMemo(() => {
    const of = `${signature}/${fontSize}`
    const before = grown.current.of === of ? grown.current.widths : []
    const next = columns.map((c, i) => Math.max(before[i] ?? 0, initialWidth(c, i, rows, fontSize, keyColumns.includes(c.name))))
    const same = next.length === before.length && next.every((w, i) => w === before[i])
    if (!same) grown.current = { of, widths: next }
    return grown.current.widths
  }, [signature, fontSize, rows])
  const isHidden = (i: number): boolean => hidden.has(columnKey(columns[i]!, i))
  const widths = base.map((w, i) => (columns[i] && isHidden(i) ? 0 : resized[ids[i]!] ?? w))

  /** Columns that stay at the left while the others scroll, by columnKey. */
  const [ownKept, setOwnKept] = useState<ReadonlySet<string>>(() => new Set(keep !== undefined && columns[keep] ? [columnKey(columns[keep], keep)] : []))
  const kept = keptOutside ?? ownKept
  const setKept = onKeep ?? setOwnKept
  const keptCols: { index: number; start: number; size: number }[] = []
  let gutter = GUTTER
  for (const [i, c] of columns.entries()) if (kept.has(columnKey(c, i)) && !isHidden(i)) { keptCols.push({ index: i, start: gutter - GUTTER, size: widths[i]! }); gutter += widths[i]! }
  const isKept = (i: number): boolean => keptCols.some((k) => k.index === i)

  const rowsV = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => rowHeight, overscan: 12, scrollPaddingStart: headHeight })
  const colsV = useVirtualizer({ horizontal: true, count: columns.length, getScrollElement: () => scroller.current, estimateSize: (i) => (isKept(i) ? 0 : widths[i] ?? 100), overscan: 3, paddingStart: gutter, scrollPaddingStart: gutter })
  useEffect(() => { rowsV.measure(); colsV.measure() }, [fontSize, compactRows, tall, signature, resized, base, hidden, kept])

  const range = selection && {
    top: Math.min(selection.anchor.row, selection.focus.row), bottom: Math.max(selection.anchor.row, selection.focus.row),
    left: Math.min(selection.anchor.col, selection.focus.col), right: Math.max(selection.anchor.col, selection.focus.col),
  }

  const [headMenu, setHeadMenu] = useState<{ x: number; y: number; col: number } | null>(null)
  const [find, setFind] = useState<string | null>(null)
  /** The person looks for a column by its name. */
  const [finding, setFinding] = useState(false)
  const [foundAt, setFoundAt] = useState(0)
  // Millions of cells take a moment to look through, so that waits until the typing stops.
  const [wanted, setWanted] = useState('')
  useEffect(() => {
    const words = find?.trim() ?? ''
    if (!words || rows.length * columns.length < 200_000) return setWanted(words)
    const later = setTimeout(() => setWanted(words), 180)
    return () => clearTimeout(later)
  }, [find])
  /** Where the words are, as one number for each cell, in reading order. */
  const found = useMemo(() => {
    const out: number[] = []
    if (!wanted) return out
    const match = new RegExp(wanted.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'i')
    for (let r = 0; r < rows.length && out.length < MOST_FOUND; r++) {
      for (let c = 0; c < columns.length; c++) if (!isHidden(c) && match.test(cellText(rows[r]![c]))) out.push(r * columns.length + c)
    }
    return out
  }, [wanted, rows, columns, hidden])
  const foundSet = useMemo(() => new Set(found), [found])
  const goTo = (i: number): void => {
    if (!found.length) return
    const at = (i + found.length) % found.length
    setFoundAt(at)
    moveTo({ row: Math.floor(found[at]! / columns.length), col: found[at]! % columns.length }, false)
  }
  // Before the count is painted, so that an Enter right after it is not undone.
  useLayoutEffect(() => { if (find) goTo(0) }, [found])

  const startEdit = (at: CellRef, value?: string): void => {
    if (!editing?.canEdit(at.row, at.col)) return
    setEditor({ ...at, value: value ?? cellText(rows[at.row]?.[at.col]) })
  }
  const commit = (move?: 'down' | 'right'): void => {
    if (!editor) return
    const { row, col, value } = editor
    setEditor(null)
    if (value !== cellText(rows[row]?.[col]) || (rows[row]?.[col] === null && value !== '')) editing?.onEdit(row, col, value)
    scroller.current?.focus({ preventScroll: true })
    if (move) moveTo({ row: clamp(row + (move === 'down' ? 1 : 0), 0, rows.length - 1), col: clamp(col + (move === 'right' ? 1 : 0), 0, columns.length - 1) }, false)
  }
  const moveTo = (focus: CellRef, extend: boolean): void => {
    onSelect({ anchor: extend && selection ? selection.anchor : focus, focus })
    rowsV.scrollToIndex(focus.row)
    if (!isKept(focus.col)) colsV.scrollToIndex(focus.col)
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (editor || (!rows.length && !((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z'))) return
    const command = e.metaKey || e.ctrlKey
    if (command && e.shiftKey && e.key.toLowerCase() === 'c') {
      e.preventDefault()
      if (selection) copyNow(true)
      return
    }
    if (command && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      e.stopPropagation()
      setFind(find ?? '')
      return
    }
    if (command && e.key.toLowerCase() === 'l') {
      e.preventDefault()
      e.stopPropagation()
      setFind(null)
      setFinding(true)
      return
    }
    if (command && editing && (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
      e.preventDefault()
      const again = e.shiftKey || e.key.toLowerCase() === 'y'
      if (!(again ? editing.onRedo?.() : editing.onUndo?.())) toast(again ? 'Nothing to redo' : 'Nothing to undo')
      return
    }
    if (command && e.key.toLowerCase() === 'a') {
      e.preventDefault()
      onSelect({ anchor: { row: 0, col: 0 }, focus: { row: rows.length - 1, col: columns.length - 1 } })
      return
    }
    const at = selection?.focus ?? { row: 0, col: 0 }
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 300) / rowHeight) - 2)
    const moves: Record<string, CellRef> = {
      ArrowUp: { row: command ? 0 : at.row - 1, col: at.col }, ArrowDown: { row: command ? rows.length - 1 : at.row + 1, col: at.col },
      ArrowLeft: { row: at.row, col: command ? 0 : at.col - 1 }, ArrowRight: { row: at.row, col: command ? columns.length - 1 : at.col + 1 },
      PageUp: { row: at.row - page, col: at.col }, PageDown: { row: at.row + page, col: at.col },
      Home: { row: at.row, col: 0 }, End: { row: at.row, col: columns.length - 1 },
    }
    const next = moves[e.key]
    if (next) {
      e.preventDefault()
      let col = clamp(next.col, 0, columns.length - 1)
      // Steps over hidden columns, and stays where it is when there is no other on that side.
      const way = next.col < at.col || e.key === 'End' || (e.key === 'ArrowRight' && command) ? -1 : 1
      while (columns[col] && isHidden(col)) col += way
      if (!columns[col]) col = at.col
      moveTo({ row: clamp(next.row, 0, rows.length - 1), col }, e.shiftKey)
    } else if (!selection) return
    else if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault()
      startEdit(at)
    } else if (e.key.length === 1 && !command && !e.altKey) {
      e.preventDefault()
      startEdit(at, e.key)
    }
  }

  const copyable: Copyable = { columns, rows, hidden, engine, keyColumns, whole, table, selection }
  /** A short light on the cells that were copied. */
  const [lit, setLit] = useState(false)
  useEffect(() => {
    if (!lit) return
    const later = setTimeout(() => setLit(false), 450)
    return () => clearTimeout(later)
  }, [lit])
  const [copyingAs, setCopyingAs] = useState(false)
  const withNames = useRef(false)
  /** Goes through the copy event, where a page can put more than text on the clipboard. */
  const copyNow = (names: boolean): void => {
    scroller.current?.focus({ preventScroll: true })
    withNames.current = names
    void attempt(() => api.copySelection())
  }
  const onCopy = (e: CopyEvent): void => {
    if (editor || !range) return
    e.preventDefault()
    const names = withNames.current
    withNames.current = false
    const shown = columns.map((_, i) => i).filter((i) => i >= range.left && i <= range.right && (!isHidden(i) || range.left === range.right))
    const picked = rows.slice(range.top, range.bottom + 1)
    const block = { columns: shown.map((i) => columns[i]!), rows: picked.map((r) => shown.map((i) => r[i] ?? null)) }
    setLit(true)
    if (block.rows.some((r) => r.some(isClipped)) && whole) return void copyValues(copyable, names ? 'names' : 'plain')
    e.clipboardData.setData('text/plain', plainText(block, names))
    const html = htmlTable(block, names)
    if (html) e.clipboardData.setData('text/html', html)
    // With the names as a first row, it is no longer the same block.
    if (!names && (html || (block.columns.length === 1 && block.rows.length === 1))) e.clipboardData.setData(BLOCK_TYPE, packBlock(block))
    say(block, names, block.rows.some((r) => r.some(isClipped)))
  }

  const onPaste = (e: CopyEvent): void => {
    if (editor || !editing || !range) return
    e.preventDefault()
    const own = unpackBlock(e.clipboardData.getData(BLOCK_TYPE))
    let block: (string | null)[][]
    try {
      block = own ?? readCsv(e.clipboardData.getData('text/plain').replace(/\r?\n$/, ''), '\t')
    } catch {
      return toast('The copied cells could not be read.', 'bad')
    }
    if (!block.length) return
    // One value fills everything that is selected.
    if (block.length === 1 && block[0]!.length === 1) {
      const value = block[0]![0]!
      block = Array.from({ length: range.bottom - range.top + 1 }, () => Array.from({ length: range.right - range.left + 1 }, () => value))
    }
    editing.onPaste({ row: range.top, col: range.left }, block, own !== null)
  }
  // The browser sends these to where text was selected last, such as in the query above, and not to the grid that has the focus.
  const clip = useRef({ onCopy, onPaste })
  useLayoutEffect(() => { clip.current = { onCopy, onPaste } })
  useEffect(() => {
    const send = (e: globalThis.ClipboardEvent): void => {
      const at = document.activeElement
      if (!e.clipboardData || !at || !scroller.current?.contains(at) || at.matches('input, textarea, select')) return
      if (e.type === 'copy') clip.current.onCopy(e as CopyEvent)
      else clip.current.onPaste(e as CopyEvent)
      if (e.defaultPrevented) e.stopPropagation()
    }
    document.addEventListener('copy', send, true)
    document.addEventListener('paste', send, true)
    return () => { document.removeEventListener('copy', send, true); document.removeEventListener('paste', send, true) }
  }, [])
  const resize = (e: PointerEvent, index: number): void => {
    e.preventDefault()
    e.stopPropagation()
    sizing.current = true
    const startX = e.clientX
    const startWidth = widths[index]!
    const key = ids[index]!
    const move = (m: globalThis.PointerEvent): void => setResized((r) => ({ ...r, [key]: clamp(startWidth + m.clientX - startX, 48, 1200) }))
    const up = (): void => {
      sizing.current = false
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  useEffect(() => {
    const up = (): void => void (dragging.current = false)
    window.addEventListener('pointerup', up)
    return () => window.removeEventListener('pointerup', up)
  }, [])

  const cols = colsV.getVirtualItems().filter((v) => columns[v.index] && !isHidden(v.index) && !isKept(v.index))
  const fit = (index: number): void => setResized((r) => ({ ...r, [ids[index]!]: initialWidth(columns[index]!, index, rows, fontSize, keyColumns.includes(columns[index]!.name)) }))
  const headItems = (index: number): MenuItem[] => {
    const { name } = columns[index]!
    const now = sort?.column === name ? sort : null
    return [
      ...(setSort ? [
        { label: 'Sort ascending', disabled: now !== null && !now.descending, run: () => setSort({ column: name, descending: false }) },
        { label: 'Sort descending', disabled: now?.descending === true, run: () => setSort({ column: name, descending: true }) },
        ...(now ? [{ label: 'Remove sorting', run: () => setSort(null) }] : []), 'line' as const,
      ] : []),
      ...(onSummary ? [{ label: 'Summarize column', run: () => onSummary(index) }, ...(trace ? [] : ['line' as const])] : []),
      ...(trace ? [{ label: trace.label, run: () => trace.run(index) }, 'line' as const] : []),
      { label: 'Go to a column…', run: () => { setFind(null); setFinding(true) } },
      { label: 'Copy name', run: () => { void api.copy(name); toast('Copied the name') } },
      { label: 'Copy its values', disabled: !rows.length, run: () => void copyValues({ ...copyable, selection: { anchor: { row: 0, col: index }, focus: { row: rows.length - 1, col: index } } }, 'plain') },
      ...(personal ? [personal[index] ? { label: 'Not personal data, show it', run: () => void markPersonal(name, false) } : { label: 'Personal data, hide it', run: () => void markPersonal(name, true) }] : []),
      { label: 'Fit to its values', run: () => fit(index) },
      { label: isKept(index) ? 'Let it scroll with the others' : 'Keep in sight at the left', run: () => { const next = new Set(kept); if (!next.delete(columnKey(columns[index]!, index))) next.add(columnKey(columns[index]!, index)); setKept(next) } },
      { label: 'Hide column', disabled: hidden.size >= columns.length - 1, run: () => { onSelect(null); onHide(new Set([...hidden, columnKey(columns[index]!, index)])) } },
      ...(hidden.size ? [{ label: `Show ${hidden.size} hidden ${hidden.size === 1 ? 'column' : 'columns'}`, run: () => onHide(new Set()) }] : []),
      ...(onColumns ? [{ label: 'Choose columns…', run: onColumns }] : []),
    ]
  }
  const headOf = (v: { index: number; start: number; size: number }): ReactElement => {
    const column = columns[v.index]!
    const sorted = sort?.column === column.name
    return (
      <div key={v.index} className="grid-th" role="columnheader" aria-label={column.name} data-kind={column.kind} aria-sort={sorted ? (sort.descending ? 'descending' : 'ascending') : undefined}
        draggable={onMove ? true : undefined} data-dragged={dragged === v.index ? '' : undefined} data-over={dragged !== null && over === v.index && dragged !== v.index ? (dragged < v.index ? 'after' : 'before') : undefined}
        onDragStart={(e) => {
          // The edge of a column changes its width.
          if (sizing.current) return e.preventDefault()
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', column.name)
          setDragged(v.index)
        }} onDragEnd={() => { setDragged(null); setOver(null) }} onDragOver={(e) => { if (dragged !== null) { e.preventDefault(); setOver(v.index) } }}
        onDrop={(e) => { e.preventDefault(); if (dragged !== null && dragged !== v.index) onMove?.(dragged, v.index) }}
        style={{ left: v.start, width: v.size }} title={`${column.name}${column.type ? `  ${column.type}` : ''}${personal?.[v.index] ? `. ${veilTitle(personal[v.index]!)}` : ''}`} onClick={() => onSort?.(column.name)} onContextMenu={(e) => { e.preventDefault(); setHeadMenu({ x: e.clientX, y: e.clientY, col: v.index }) }} data-sortable={onSort ? '' : undefined}>
        {keyColumns.includes(column.name) && <Icon name="key" size={12} />}
        <span className="name">{column.name}{column.type && <small>{column.type}</small>}</span>
        {personal?.[v.index] && <Icon name="hidden" size={12} />}
        {sorted && <Icon name={sort.descending ? 'descending' : 'ascending'} size={12} className="sort" />}
        <span className="grip" onPointerDown={(e) => resize(e, v.index)} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => { e.stopPropagation(); fit(v.index) }} />
      </div>
    )
  }
  const cellOf = (rowIndex: number, v: { index: number; start: number; size: number }): ReactElement => {
    const cell = rows[rowIndex]![v.index]
    const kind = columns[v.index]!.kind
    const at = { row: rowIndex, col: v.index }
    const isEditing = editor?.row === at.row && editor.col === at.col
    const selected = range && at.row >= range.top && at.row <= range.bottom && at.col >= range.left && at.col <= range.right
    const focused = selection?.focus.row === at.row && selection.focus.col === at.col
    const go = cell !== null && cell !== undefined && !isEditing ? follow?.(at) : null
    return (
      <div key={v.index} role="gridcell" className="grid-td" data-kind={kind} data-selected={selected ? '' : undefined} data-focused={focused ? '' : undefined} data-found={foundSet.has(at.row * columns.length + at.col) ? '' : undefined}
        data-changed={changed?.has(`${at.row}:${at.col}`) ? '' : undefined} data-dirty={editing?.isDirty(at.row, at.col) ? '' : undefined} style={{ left: v.start, width: v.size }}
        onPointerDown={(e) => {
          if (isEditing || e.button !== 0) return
          e.preventDefault()
          if (editor) commit()
          scroller.current?.focus({ preventScroll: true })
          dragging.current = true
          onSelect({ anchor: e.shiftKey && selection ? selection.anchor : at, focus: at })
        }}
        onPointerEnter={() => dragging.current && selection && onSelect({ anchor: selection.anchor, focus: at })}
        onDoubleClick={() => startEdit(at)}
        onContextMenu={(e) => {
          if (isEditing) return
          e.preventDefault()
          if (!selected) onSelect({ anchor: at, focus: at })
          setContext({ x: e.clientX, y: e.clientY, at })
        }}>
        {go && <button className="follow" tabIndex={-1} aria-label="Open the row this points to" title="Open the row this points to" onPointerDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onClick={go}><Icon name="follow" size={12} /></button>}
        {isEditing ? (
          <><input autoFocus list={editing?.optionsOf?.(at.col) ? 'grid-options' : undefined} className="grid-input" aria-label={columns[v.index]!.name} value={editor.value} onChange={(e) => setEditor({ ...editor, value: e.target.value })} onBlur={() => commit()}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') commit('down')
              else if (e.key === 'Tab') { e.preventDefault(); commit('right') }
              else if (e.key === 'Escape') { setEditor(null); scroller.current?.focus({ preventScroll: true }) }
            }} />{editing?.optionsOf?.(at.col) && <datalist id="grid-options">{editing.optionsOf(at.col)!.map((o) => <option key={o} value={o} />)}</datalist>}</>
        ) : cell === null ? <span className="null">NULL</span>
          : cell === undefined ? <span className="null">default</span>
          : tall ? cellText(cell).slice(0, 1200) : cellText(cell).slice(0, 400).replace(/[\r\n]+/g, ' ⏎ ')}
      </div>
    )
  }
  return (
    <div className="grid-wrap">
    {finding && <ColumnFinder columns={columns} onClose={() => { setFinding(false); scroller.current?.focus({ preventScroll: true }) }} onPick={(col) => {
      setFinding(false)
      if (isHidden(col)) onHide(new Set([...hidden].filter((k) => k !== columnKey(columns[col]!, col))))
      const at = { row: selection?.focus.row ?? 0, col }
      onSelect({ anchor: at, focus: at })
      scroller.current?.focus({ preventScroll: true })
    }} />}
    {find !== null && (
      <div className="find-bar" role="search">
        <Icon name="search" size={14} />
        <input autoFocus aria-label="Find in these rows" placeholder="Find in these rows" value={find} onChange={(e) => setFind(e.target.value)} onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); goTo(foundAt + (e.shiftKey ? -1 : 1)) }
          if (e.key === 'Escape') { setFind(null); scroller.current?.focus({ preventScroll: true }) }
        }} />
        <span className="muted">{!find.trim() || find.trim() !== wanted ? '' : found.length ? `${(foundAt + 1).toLocaleString('en-US')} of ${found.length.toLocaleString('en-US')}${found.length >= MOST_FOUND ? '+' : ''}` : 'None'}</span>
        <button className="icon-button" aria-label="Previous match" disabled={!found.length} onClick={() => goTo(foundAt - 1)}><Icon name="ascending" size={13} /></button>
        <button className="icon-button" aria-label="Next match" disabled={!found.length} onClick={() => goTo(foundAt + 1)}><Icon name="descending" size={13} /></button>
        <button className="icon-button" aria-label="Close search" onClick={() => { setFind(null); scroller.current?.focus({ preventScroll: true }) }}><Icon name="close" size={13} /></button>
      </div>
    )}
    <div className="grid" ref={scroller} tabIndex={0} role="grid" aria-rowcount={rows.length} aria-colcount={columns.length} onKeyDown={onKeyDown} data-copied={lit ? '' : undefined} data-tall={tall ? '' : undefined} style={{ fontSize }}>
      <div className="grid-head" style={{ width: colsV.getTotalSize(), height: headHeight }}>
        <div className="grid-corner" style={{ width: GUTTER }} />
        {keptCols.length > 0 && <div className="grid-kept" style={{ left: GUTTER, width: gutter - GUTTER }}>{keptCols.map(headOf)}</div>}
        {cols.map(headOf)}
      </div>
      <div className="grid-body" style={{ width: colsV.getTotalSize(), height: rowsV.getTotalSize() }}>
        {rowsV.getVirtualItems().map((r) => {
          const state = editing?.rowState(r.index)
          return (
            <div key={r.key} className="grid-row" role="row" data-state={state ?? undefined} style={{ transform: `translateY(${r.start}px)`, height: rowHeight }}>
              <div className="grid-num" style={{ width: GUTTER }} onPointerDown={(e) => {
                e.preventDefault()
                scroller.current?.focus({ preventScroll: true })
                onSelect({ anchor: { row: e.shiftKey && selection ? selection.anchor.row : r.index, col: 0 }, focus: { row: r.index, col: columns.length - 1 } })
              }}>{state === 'new' ? 'new' : state === 'total' ? '' : firstRowNumber + r.index}</div>
              {keptCols.length > 0 && <div className="grid-kept" style={{ left: GUTTER, width: gutter - GUTTER }}>{keptCols.map((v) => cellOf(r.index, v))}</div>}
              {cols.map((v) => cellOf(r.index, v))}
            </div>
          )
        })}
      </div>
      {context && (
        <ContextMenu x={context.x} y={context.y} close={() => setContext(null)} items={[
          ...(menu?.(context.at) ?? []),
          ...(onSummary ? [{ label: `Summarize ${columns[context.at.col]!.name}`, run: () => onSummary(context.at.col) }] : []),
          { heading: 'Copy' }, ...copyItems(copyable, context.at.col, () => setCopyingAs(true), copyNow),
        ]} />
      )}
      {headMenu && <ContextMenu x={headMenu.x} y={headMenu.y} close={() => setHeadMenu(null)} items={headItems(headMenu.col)} />}
    </div>
    {copyingAs && <CopyAsDialog from={copyable} onClose={() => { setCopyingAs(false); scroller.current?.focus({ preventScroll: true }) }} />}
    </div>
  )
}

interface InspectorProps {
  columns: ResultColumn[]
  row: Cell[] | undefined
  col: number
  canEdit: (col: number) => boolean
  onChange: (col: number, value: string | null) => void
  onPick: (col: number) => void
  onClose: () => void
  /** Reads a value of this row that was too large to come with the others. */
  load?: ((column: number) => Promise<string>) | undefined
}

export function NothingPicked({ onClose }: { onClose: () => void }): ReactElement {
  return (
    <aside className="inspector" aria-label="Value">
      <header><span className="grow" /><button className="icon-button" aria-label="Close value panel" onClick={onClose}><Icon name="close" /></button></header>
      <p className="empty">Select a cell to see its value in full, or its whole row.</p>
    </aside>
  )
}

/** Shows one value in full, or every value of its row below each other. */
/** Reads one value again without its limit. The row is found by its key. */
export function wholeValue(connection: string, database: string, detail: TableDetail, names: (string | null)[], row: Cell[] | undefined): ((column: number) => Promise<string>) | undefined {
  const keys = detail.rowKey.map((name) => ({ name, cell: row?.[names.indexOf(name)] }))
  if (!keys.length || keys.some((k) => typeof k.cell !== 'string')) return undefined
  return async (column) => (await api.wholeValue(connection, database, { schema: detail.schema, table: detail.name, filters: keys.map((k) => ({ column: k.name, op: '=', value: k.cell as string })), rawWhere: '', sort: null, limit: 1, offset: 0 }, names[column]!)) ?? ''
}

/** Finds a column of a wide table by a part of its name, and goes there. */
function ColumnFinder({ columns, onPick, onClose }: { columns: ResultColumn[]; onPick: (col: number) => void; onClose: () => void }): ReactElement {
  const [text, setText] = useState('')
  const [at, setAt] = useState(0)
  const needle = text.trim().toLowerCase()
  const found = columns.map((c, i) => ({ c, i, place: c.name.toLowerCase().indexOf(needle) })).filter((x) => x.place >= 0).sort((a, b) => Math.min(a.place, 1) - Math.min(b.place, 1)).slice(0, 100)
  return (
    <div className="find-bar" role="search">
      <Icon name="search" size={14} />
      <input autoFocus aria-label="Go to a column" placeholder="Go to a column" value={text} onBlur={onClose} onChange={(e) => { setText(e.target.value); setAt(0) }} onKeyDown={(e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (found.length) setAt((at + (e.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length) }
        if (e.key === 'Enter') { e.preventDefault(); if (found[at]) onPick(found[at].i) }
        if (e.key === 'Escape') { e.stopPropagation(); onClose() }
      }} />
      <ul className="column-list" role="listbox" aria-label="Columns">
        {found.map(({ c, i }, k) => (
          <li key={i} role="option" aria-selected={k === at} ref={k === at ? (e) => e?.scrollIntoView({ block: 'nearest' }) : undefined}>
            <button tabIndex={-1} onPointerDown={(e) => { e.preventDefault(); onPick(i) }}><span>{c.name}</span><small>{c.type}</small></button>
          </li>
        ))}
        {!found.length && <li className="muted pad">No column has this in its name.</li>}
      </ul>
    </div>
  )
}

export function Inspector({ columns, row, col, canEdit, onChange, onPick, onClose, load }: InspectorProps): ReactElement {
  const [whole, setWhole] = useState(() => localStorage.getItem('inspect') === 'row')
  const column = columns[col]!
  const show = (all: boolean): void => { setWhole(all); localStorage.setItem('inspect', all ? 'row' : 'value') }
  return (
    <aside className="inspector" aria-label={whole ? 'Row' : 'Value'}>
      <header>
        <div className="segments" role="group" aria-label="What to show">
          <button aria-pressed={!whole} onClick={() => show(false)}>Value</button>
          <button aria-pressed={whole} onClick={() => show(true)}>Row</button>
        </div>
        <span className="grow" />
        <button className="icon-button" aria-label="Close value panel" onClick={onClose}><Icon name="close" /></button>
      </header>
      {whole ? <RowForm columns={columns} row={row} col={col} canEdit={canEdit} onChange={onChange} onPick={onPick} />
        : <OneValue column={column} cell={row?.[col]} {...(load ? { load: () => load(col) } : {})} {...(canEdit(col) ? { onChange: (value: string | null) => onChange(col, value) } : {})} />}
    </aside>
  )
}

function RowForm({ columns, row, col, canEdit, onChange, onPick }: Omit<InspectorProps, 'onClose' | 'load'>): ReactElement {
  const [search, setSearch] = useState('')
  const list = useRef<HTMLDivElement>(null)
  // Keeps up with the grid, but does not move while the person types here.
  useEffect(() => { if (!list.current?.contains(document.activeElement)) list.current?.querySelector('[data-current]')?.scrollIntoView({ block: 'nearest' }) }, [col, row])
  const needle = search.trim().toLowerCase()
  return (
    <>
      {columns.length > 8 && <div className="search"><Icon name="search" size={14} /><input aria-label="Filter columns" placeholder="Filter columns" value={search} onChange={(e) => setSearch(e.target.value)} /></div>}
      <div className="row-form" ref={list}>
        {columns.map((c, i) => {
          if (needle && !c.name.toLowerCase().includes(needle)) return null
          const cell = row?.[i]
          const text = cellText(cell)
          const editable = canEdit(i) && !isClipped(cell)
          return (
            <label key={i} data-current={i === col ? '' : undefined}>
              <span><strong>{c.name}</strong><small>{c.type}</small></span>
              <textarea key={`${text}/${cell === null}`} rows={1} spellCheck={false} readOnly={!editable} defaultValue={text.slice(0, 20_000)} placeholder={cell === null ? 'NULL' : cell === undefined ? 'default' : ''}
                onFocus={() => { if (i !== col) onPick(i) }} onBlur={(e) => { if (editable && e.target.value !== text && text.length <= 20_000) onChange(i, e.target.value) }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') { e.stopPropagation(); e.currentTarget.value = text; e.currentTarget.blur() }
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur() }
                }} />
            </label>
          )
        })}
      </div>
    </>
  )
}

function OneValue({ column, cell, onChange, load }: { column: ResultColumn; cell: Cell | undefined; onChange?: ((value: string | null) => void) | undefined; load?: () => Promise<string> }): ReactElement {
  const [loaded, setLoaded] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const current = useRef(cell)
  useEffect(() => { current.current = cell; setLoaded(null); setLoading(false) }, [cell, column.name])
  const short = cellText(cell)
  const text = loaded ?? short
  const clipped = isClipped(cell) && loaded === null
  const picture = useMemo(() => pictureIn(short), [short])
  const shown = useMemo(() => (picture && !clipped ? pictureUrl(text, picture) : null), [picture, clipped, text])
  const [size, setSize] = useState('')
  const loadAll = async (): Promise<void> => {
    setLoading(true)
    const value = await attempt(load!)
    if (current.current !== cell) return
    setLoading(false)
    if (value !== undefined) setLoaded(value)
  }
  const [draft, setDraft] = useState<string | null>(null)
  useEffect(() => setDraft(null), [cell, column.name])
  const pretty = useMemo(() => {
    if (draft !== null || (column.kind !== 'json' && !/^\s*[[{]/.test(text))) return null
    try {
      JSON.parse(text)
      return indentJson(text)
    } catch {
      return null
    }
  }, [text, draft, column.kind])
  const binary = column.kind === 'binary' || picture !== null
  const [asTree, setAsTree] = useState(() => localStorage.getItem('json') === 'tree')
  const nested = pretty !== null && !clipped
  const look = (tree: boolean): void => { setAsTree(tree); localStorage.setItem('json', tree ? 'tree' : 'text') }
  const readings = useMemo(() => (clipped || picture || cell === null || cell === undefined ? [] : readingsOf(text, column.kind, column.name)), [text, clipped, picture, column])
  /** Two letters for each byte, after 0x. */
  const hex = binary && /^(?:0x|\\x)[\da-f]+$/i.test(short)
  return (
    <>
      <div className="value-name"><strong>{column.name}</strong><span className="muted">{column.type}</span>{nested && (
        <div className="segments" role="group" aria-label="How to show JSON"><button aria-pressed={!asTree} onClick={() => look(false)}>Text</button><button aria-pressed={asTree} onClick={() => look(true)}>Tree</button></div>
      )}</div>
      {cell === null && draft === null && <p className="muted pad">NULL</p>}
      {clipped && <p className="muted pad">{load ? <>This is only its start. <button className="link" disabled={loading} onClick={() => void loadAll()}>{loading ? 'Loading' : picture ? 'Show the picture' : 'Load all of it'}</button></> : 'This value is too large to show in full. Export it to get all of it.'}</p>}
      {shown && draft === null && <figure><img src={shown} alt={`Picture in ${column.name}`} onLoad={(e) => setSize(`${e.currentTarget.naturalWidth} × ${e.currentTarget.naturalHeight}`)} /><figcaption>{picture!.extension.toUpperCase()}{size && `, ${size}`}</figcaption></figure>}
      {nested && asTree ? <JsonTree key={text} text={text} /> : <textarea data-below={shown ? '' : undefined} spellCheck={false} aria-label={`Value of ${column.name}`} readOnly={!onChange || isClipped(cell)} value={draft ?? pretty ?? (binary && text.length > 20_000 ? `${text.slice(0, 20_000)}…` : text)} placeholder={cell === undefined ? 'The default will be used' : ''} onChange={(e) => setDraft(e.target.value)} />}
      {readings.length > 0 && draft === null && (
        <dl className="readings" aria-label="Also reads as">
          {readings.map((r) => <div key={r.label}><dt>{r.label}<button className="icon-button" aria-label={`Copy ${r.label.toLowerCase()}`} title="Copy" onClick={() => { void api.copy(r.text); toast('Copied') }}><Icon name="copy" size={13} /></button></dt><dd>{r.text.slice(0, 4000)}</dd></div>)}
        </dl>
      )}
      <footer>
        <span className="muted">{(clipped && isClipped(cell) ? (hex ? cell.bytes / 2 - 1 : cell.bytes) : hex ? text.length / 2 - 1 : text.length).toLocaleString('en-US')} {clipped || hex ? 'bytes' : 'characters'}</span>
        {!clipped && text !== '' && <button onClick={() => { void api.copy(pretty ?? text); toast('Copied') }}>Copy</button>}
        {binary && !clipped && text !== '' && <button onClick={() => void attempt(() => api.saveBytes(`${column.name}.${picture?.extension ?? 'bin'}`, text)).then((path) => path && toast('Saved', 'good'))}>Save as a file</button>}
        {onChange && !isClipped(cell) && !(binary && text.length > 20_000) && (
          <>
            <button onClick={() => onChange(null)} disabled={cell === null}>Set NULL</button>
            <button className="primary" disabled={draft === null} onClick={() => draft !== null && onChange(draft)}>Apply</button>
          </>
        )}
      </footer>
    </>
  )
}

/** Indents JSON without parsing numbers, which would round large ones. */
export function indentJson(text: string): string {
  let out = ''
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (inString) {
      out += c
      if (c === '\\') out += text[++i] ?? ''
      else if (c === '"') inString = false
    } else if (c === '"') {
      inString = true
      out += c
    } else if (c === '{' || c === '[') {
      const close = /^\s*[}\]]/.exec(text.slice(i + 1, i + 50))
      if (close) {
        out += c + close[0].trim()
        i += close[0].length
      } else out += `${c}\n${'  '.repeat(++depth)}`
    } else if (c === '}' || c === ']') out += `\n${'  '.repeat(--depth)}${c}`
    else if (c === ',') out += `,\n${'  '.repeat(depth)}`
    else if (c === ':') out += ': '
    else if (!/\s/.test(c)) out += c
  }
  return out
}
