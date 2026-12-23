import { isClipped, type Cell, type ResultColumn } from './types'

const plain = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 })

/** What a block of cells holds, in a few words: how many values, and the sum, average and range of the numbers. */
export function summarise(columns: ResultColumn[], rows: Cell[][]): string {
  let filled = 0
  let numbers = 0
  let sum = 0
  let low = Infinity
  let high = -Infinity
  let exact = true
  for (const row of rows) {
    for (const [i, column] of columns.entries()) {
      const cell = row[i]
      if (cell === null || cell === undefined) continue
      filled++
      if (column.kind !== 'number' || isClipped(cell)) continue
      const n = Number(cell)
      if (!Number.isFinite(n) || cell.trim() === '') continue
      // Past this size a sum would be rounded without anyone noticing.
      if (Math.abs(n) > Number.MAX_SAFE_INTEGER) exact = false
      numbers++
      sum += n
      low = Math.min(low, n)
      high = Math.max(high, n)
    }
  }
  const count = `${plain.format(filled)} ${filled === 1 ? 'value' : 'values'}`
  if (numbers < 2 || !exact || Math.abs(sum) > Number.MAX_SAFE_INTEGER) return count
  return `${count}, sum ${plain.format(sum)}, average ${plain.format(sum / numbers)}, ${plain.format(low)} to ${plain.format(high)}`
}
