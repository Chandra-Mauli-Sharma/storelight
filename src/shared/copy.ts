import { formatter } from './export'
import { mongoLiteral } from './mongo'
import { literal, qualified, quoteIdent, typedLiteral } from './sql'
import { isClipped, isSql, type Cell, type Engine, type ResultColumn, type TextFormat } from './types'

/** What was picked in a grid: the columns that can be seen, and their cells. */
export interface Block {
  columns: ResultColumn[]
  rows: Cell[][]
}
export type CopyFormat = 'plain' | 'names' | TextFormat | 'updates'

/** Holds a block as it is, for a paste into another grid of Storelight. */
export const BLOCK_TYPE = 'application/x-storelight-cells'
/** A table of more cells than this is slow to paste, and is copied as text alone. */
const MOST_IN_TABLE = 200_000
/** What a cell of Excel can hold as text. */
const MOST_AS_TEXT = 255

const textOf = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : isClipped(cell) ? cell.preview : cell)
const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const isSingle = ({ columns, rows }: Block): boolean => columns.length === 1 && rows.length === 1

/** Tab-separated, as spreadsheets write it. One value alone is given as it is. */
export function plainText(block: Block, names: boolean): string {
  const field = (text: string): string => (/[\t\n\r"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text)
  if (!names && isSingle(block)) return textOf(block.rows[0]![0])
  const lines = block.rows.map((r) => block.columns.map((_, i) => field(textOf(r[i]))).join('\t'))
  return (names ? [block.columns.map((c) => field(c.name)).join('\t'), ...lines] : lines).join('\n')
}

/** Would a spreadsheet make something else of this value, such as 7 out of 007? */
function staysText(value: string, column: ResultColumn): boolean {
  if (value === '' || value.length > MOST_AS_TEXT) return false
  if (column.kind === 'number') return value.replace(/^-/, '').replace(/^0?\./, '').replace(/[.]|e.*$/gi, '').length > 15
  if (column.kind === 'temporal' || column.kind === 'boolean') return false
  return /^\s*[-+=@.\d]/.test(value) || /^\s*(?:true|false)\s*$/i.test(value) || /^\s*[a-z]{3,9}[ -.]?\d{1,4}\b/i.test(value)
}

/** The same cells as a table, for documents, mail and spreadsheets. Null for one value, or for too many. */
export function htmlTable(block: Block, names: boolean): string | null {
  if ((!names && isSingle(block)) || block.columns.length * block.rows.length > MOST_IN_TABLE) return null
  const cell = (value: Cell | undefined, column: ResultColumn): string => {
    const text = textOf(value)
    const style = [...(column.kind === 'number' ? ['text-align:right'] : []), ...(staysText(text, column) ? ["mso-number-format:'\\@'"] : [])].join(';')
    // Without this, Excel begins a new row at each line break.
    const inside = escaped(text).replace(/\r\n?|\n/g, '<br style="mso-data-placement:same-cell">')
    return `<td${style ? ` style="${style}"` : ''}>${inside}</td>`
  }
  const head = names ? `<thead><tr>${block.columns.map((c) => `<th style="text-align:${c.kind === 'number' ? 'right' : 'left'}">${escaped(c.name)}</th>`).join('')}</tr></thead>` : ''
  return `<meta charset="utf-8"><table>${head}<tbody>${block.rows.map((r) => `<tr>${block.columns.map((c, i) => cell(r[i], c)).join('')}</tr>`).join('')}</tbody></table>`
}

export const packBlock = (block: Block): string => JSON.stringify(block.rows.map((r) => block.columns.map((_, i) => (r[i] === null ? null : textOf(r[i])))))
export function unpackBlock(text: string): (string | null)[][] | null {
  try {
    const found: unknown = JSON.parse(text)
    return Array.isArray(found) && found.length > 0 && found.every((r) => Array.isArray(r) && r.length > 0 && r.every((v) => v === null || typeof v === 'string')) ? (found as (string | null)[][]) : null
  } catch {
    return null
  }
}

/** PostgreSQL reads a number between quotes as well, but nobody writes it like that. */
function written(value: string | null, column: ResultColumn, engine: Engine): string {
  return engine === 'postgres' && column.kind === 'number' && value !== null && /^-?\d+(?:\.\d+)?$/.test(value) ? value : typedLiteral(value, column, engine)
}

/** One UPDATE for each row, which sets the picked columns. The keys come from the whole row. */
export function updateStatements(block: Block, keys: { column: ResultColumn; cells: Cell[] }[], table: { schema: string; name: string }, engine: Engine): string {
  const set = block.columns.map((column, i) => ({ column, i })).filter(({ column }) => !keys.some((k) => k.column.name === column.name))
  if (!keys.length || !set.length) return ''
  const target = qualified(table.schema, table.name, engine)
  return block.rows.map((r, n) => {
    const values = set.map(({ column, i }) => `${quoteIdent(column.name, engine)} = ${written(r[i] === null ? null : textOf(r[i]), column, engine)}`)
    const where = keys.map(({ column, cells }) => (cells[n] === null ? `${quoteIdent(column.name, engine)} IS NULL` : `${quoteIdent(column.name, engine)} = ${written(textOf(cells[n]), column, engine)}`))
    return `UPDATE ${target} SET ${values.join(', ')} WHERE ${where.join(' AND ')};`
  }).join('\n')
}

/** The different values of a column, to paste between the brackets of IN, or as a list of the language of the database. */
export function valueList(cells: (Cell | undefined)[], column: ResultColumn, engine: Engine): { text: string; count: number } {
  const values = [...new Set(cells.filter((c) => c !== null && c !== undefined).map(textOf))]
  if (isSql(engine) || engine === 'cassandra' || engine === 'dynamo' || engine === 'cosmos' || engine === 'influx' || engine === 'neo4j') return { text: `(${values.map((v) => (isSql(engine) ? written(v, column, engine) : literal(v, column.kind, engine))).join(', ')})`, count: values.length }
  if (engine === 'mongodb') return { text: `[${values.map((v) => mongoLiteral(v, column.type)).join(', ')}]`, count: values.length }
  return { text: `[${values.map((v) => (column.kind === 'number' && /^-?\d+(?:\.\d+)?$/.test(v) ? v : JSON.stringify(v))).join(', ')}]`, count: values.length }
}

export function formatBlock(block: Block, format: Exclude<CopyFormat, 'updates'>, engine: Engine, table: { schema: string; name: string } | null): { text: string; html: string | null } {
  if (format === 'plain' || format === 'names') return { text: plainText(block, format === 'names'), html: htmlTable(block, format === 'names') }
  const out = formatter(format, engine, table)
  return { text: (out.open(block.columns) + out.rows(block.rows) + out.close()).trimEnd(), html: null }
}
