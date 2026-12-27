import { useMemo, type ReactElement } from 'react'
import { coverCell, personalColumns, PERSONAL, standInRows, type PersonalKind } from '../../shared/personal'
import { isClipped, type Cell, type ResultColumn, type ResultSet } from '../../shared/types'
import { Icon } from './icons'
import { api } from './request'
import { attempt, getState, setState, useApp } from './state'

type Whole = ((row: number) => ((column: number) => Promise<string>) | undefined) | undefined
export interface Veil {
  columns: ResultColumn[]
  rows: Cell[][]
  /** What each column holds about people, or null while nothing is hidden. */
  kinds: (PersonalKind | null)[] | null
  covers: (row: number, col: number) => boolean
  /** Reads long values as before, and covers what comes. */
  whole: (read: Whole) => Whole
}

/** The rows as they are shown while personal data is hidden. Those from `own` on are being typed in, so they stay. */
export function useVeil(columns: ResultColumn[], rows: Cell[][], table = '', own = Infinity): Veil {
  const on = useApp((s) => s.settings.veil)
  const names = useApp((s) => s.settings.personal)
  const kinds = useMemo(() => (on ? personalColumns(columns, rows, names, table) : columns.map(() => null)), [on, names, columns, rows, table])
  const signature = kinds.join()
  const known = useMemo(() => new WeakMap<Cell[], Cell[]>(), [signature, names, columns])
  return useMemo((): Veil => {
    if (!on) return { columns, rows, kinds: null, covers: () => false, whole: (read) => read }
    const cover = (row: Cell[]): Cell[] => {
      const before = known.get(row)
      if (before) return before
      let next = row
      for (let c = 0; c < row.length; c++) {
        const cell = row[c]
        if (cell === undefined) continue
        const covered = coverCell(cell, kinds[c] ?? null, names, columns[c]?.kind === 'json')
        if (covered !== cell) { if (next === row) next = [...row]; next[c] = covered }
      }
      known.set(row, next)
      return next
    }
    const shown = rows.map((row, r) => (r < own ? cover(row) : row))
    return {
      kinds, rows: shown,
      // Dots are not numbers.
      columns: columns.map((c, i) => (kinds[i] && c.kind !== 'text' ? { ...c, kind: 'text' } : c)),
      covers: (r, c) => shown[r]?.[c] !== rows[r]?.[c],
      whole: (read) => read && ((r) => {
        const one = r < own ? read(r) : undefined
        return one && (async (c) => { const cell = coverCell(await one(c), kinds[c] ?? null, names, columns[c]?.kind === 'json'); return cell === null ? '' : isClipped(cell) ? cell.preview : cell })
      }),
    }
  }, [on, columns, rows, signature, names, own])
}
/** The same for a result that came just now, outside of a component. */
export function coveredSet(set: ResultSet): ResultSet {
  const { veil, personal } = getState().settings
  if (!veil) return set
  const kinds = personalColumns(set.columns, set.rows, personal)
  return { ...set, rows: set.rows.map((row) => row.map((cell, c) => coverCell(cell, kinds[c] ?? null, personal, set.columns[c]?.kind === 'json'))) }
}
/** A result that is only looked at. */
export function useVeiledSet(set: ResultSet, table = ''): ResultSet {
  const { columns, rows } = useVeil(set.columns, set.rows, table)
  return useMemo(() => (rows === set.rows ? set : { ...set, columns, rows }), [set, columns, rows])
}

async function change(settings: Partial<ReturnType<typeof getState>['settings']>): Promise<void> {
  const next = { ...getState().settings, ...settings }
  if (await attempt(async () => { await api.saveSettings(next); return true })) setState({ settings: next })
}
export const setVeil = (on: boolean): Promise<void> => change({ veil: on })
/** Remembers for every table whether a column of this name is personal. */
export function markPersonal(name: string, personal: boolean): Promise<void> {
  const plain = name.toLowerCase()
  const { hide, show } = getState().settings.personal
  const without = (list: string[]): string[] => list.filter((n) => n !== plain)
  return change({ personal: personal ? { hide: [...without(hide), plain], show: without(show) } : { hide: without(hide), show: [...without(show), plain] } })
}

/** Rows for a file, with made-up values in place of personal ones. */
export function madeUp(columns: ResultColumn[], rows: Cell[][], table = ''): Cell[][] {
  const { personalKey, personal } = getState().settings
  return standInRows(columns, personalKey, personal, table)(rows)
}

export function VeilChip(): ReactElement | null {
  const on = useApp((s) => s.settings.veil)
  return on ? <button className="veil-chip" title="Names, email addresses, phone numbers and the like are covered. Click to show them again." onClick={() => void setVeil(false)}><Icon name="hidden" size={13} />Personal data hidden</button> : null
}
export const veilTitle = (kind: PersonalKind): string => `${PERSONAL[kind]}, hidden`
