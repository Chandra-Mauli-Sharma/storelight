import { formatBlock, htmlTable, updateStatements, valueList, type Block } from './copy'
import { csvField, jsonValue, uniqueNames } from './export'
import { qualified, quoteIdent, typedLiteral } from './sql'
import { hasLinks, isClipped, isSql, type Cell, type Engine, type ResultColumn } from './types'

export const COPY_AS = {
  tsv: 'Tab-separated', csv: 'CSV', text: 'Text table', markdown: 'Markdown', html: 'HTML table', lines: 'Name and value',
  json: 'JSON', jsonl: 'JSON Lines', lists: 'JSON lists', yaml: 'YAML', xml: 'XML',
  sql: 'Inserts', updates: 'SQL updates', deletes: 'SQL deletes', select: 'SQL query of the values', list: 'List for IN (…)',
  python: 'Python', javascript: 'JavaScript', php: 'PHP',
} as const
export type CopyAs = keyof typeof COPY_AS
export const COPY_GROUPS: [string, CopyAs[]][] = [
  ['Tables', ['tsv', 'csv', 'text', 'markdown', 'html', 'lines']],
  ['Data', ['json', 'jsonl', 'lists', 'yaml', 'xml']],
  ['Database', ['sql', 'updates', 'deletes', 'select', 'list']],
  ['Code', ['python', 'javascript', 'php']],
]

export interface CopyOptions {
  names: boolean
  separator: ',' | ';' | '|' | '\t'
  /** What stands for NULL where the format has no word of its own for it. */
  nulls: string
}
export const COPY_OPTIONS: CopyOptions = { names: true, separator: ',', nulls: '' }
/** Which of the choices make a difference. */
export const optionsFor = (format: CopyAs): (keyof CopyOptions)[] => ({ tsv: ['names', 'nulls'], csv: ['names', 'separator', 'nulls'], text: ['names', 'nulls'], html: ['names'], lists: ['names'], lines: ['nulls'] } as Partial<Record<CopyAs, (keyof CopyOptions)[]>>)[format] ?? []

export interface CopyPlace {
  engine: Engine
  table: { schema: string; name: string } | null
  /** The key of the table, with its values in every row of the block. */
  keys: { column: ResultColumn; cells: Cell[] }[]
}

export function canCopyAs(format: CopyAs, block: Pick<Block, 'columns'>, { engine, table, keys }: { engine: Engine; table: CopyPlace['table']; keys: { column: ResultColumn }[] }): boolean {
  if (format === 'sql') return engine !== 'redis'
  if (format === 'select') return isSql(engine)
  if (format === 'deletes') return hasLinks(engine) && table !== null && keys.length > 0
  if (format === 'updates') return hasLinks(engine) && table !== null && keys.length > 0 && block.columns.some((c) => !keys.some((k) => k.column.name === c.name))
  if (format === 'list') return engine !== 'redis' && block.columns.length === 1
  return true
}

const text = (cell: Cell | undefined): string | null => (cell === null || cell === undefined ? null : isClipped(cell) ? cell.preview : cell)
/** How many columns of a terminal a text takes. Chinese, Japanese and Korean letters and pictures take two. */
const widthOf = (value: string): number => { let n = 0; for (const c of value) n += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u.test(c) ? 2 : /\p{M}/u.test(c) ? 0 : 1; return n }

function textTable({ columns, rows }: Block, { names, nulls }: CopyOptions): string {
  const lines = rows.map((r) => columns.map((_, i) => (text(r[i]) ?? nulls).replace(/\r\n?|\n/g, '⏎').replaceAll('\t', ' ')))
  const widths = columns.map((c, i) => lines.reduce((most, l) => Math.max(most, widthOf(l[i]!)), names ? widthOf(c.name) : 0))
  const line = (cells: string[]): string => cells.map((v, i) => { const gap = ' '.repeat(widths[i]! - widthOf(v)); return columns[i]!.kind === 'number' ? gap + v : v + gap }).join(' | ').trimEnd()
  return [...(names ? [line(columns.map((c) => c.name)), widths.map((w) => '-'.repeat(w)).join('-+-')] : []), ...lines.map(line)].join('\n')
}

/** Plain only when no reader of YAML would take it for something else. */
const yamlText = (value: string): string => (/^[a-z_][\w-]*(?: [\w-]+)*$/i.test(value) && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(value) ? value : JSON.stringify(value))
function yamlValue(value: string | null, column: ResultColumn): string {
  const json = jsonValue(value, column)
  // Within a line, JSON is YAML too.
  return json.startsWith('"') ? yamlText(value!) : json.replace(/[\r\n]+\s*/g, ' ')
}

const WORDS = { python: { true: 'True', false: 'False', null: 'None' }, php: { true: 'true', false: 'false', null: 'null' } }
/** Rewrites a JSON value, whose strings and numbers Python reads alike. */
const pythonValue = (json: string): string => json.replace(/"(?:[^"\\]|\\.)*"|\b(?:true|false|null)\b/g, (part) => WORDS.python[part as 'true'] ?? part)
/** In single quotes, PHP reads everything as it is but these two. */
const phpText = (value: string): string => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
const phpValue = (value: string | null, column: ResultColumn): string => { const json = column.kind === 'json' ? '"' : jsonValue(value, column); return value !== null && json.startsWith('"') ? phpText(value) : value === null ? 'null' : json }

const isName = (name: string): boolean => /^[A-Za-z_$][\w$]*$/.test(name) && name !== '__proto__'

function deleteStatements(rows: number, keys: CopyPlace['keys'], table: { schema: string; name: string }, engine: Engine): string {
  return Array.from({ length: rows }, (_, n) => `DELETE FROM ${qualified(table.schema, table.name, engine)} WHERE ${keys.map(({ column, cells }) => { const value = text(cells[n]); return `${quoteIdent(column.name, engine)} ${value === null ? 'IS NULL' : `= ${typedLiteral(value, column, engine)}`}` }).join(' AND ')};`).join('\n')
}

/** A query that gives these rows, to put in front of another one as a WITH. */
function selectValues({ columns, rows }: Block, engine: Engine): string {
  const names = uniqueNames(columns).map((n) => quoteIdent(n, engine))
  return rows.map((r, n) => `SELECT ${columns.map((c, i) => `${typedLiteral(text(r[i]), c, engine)}${n === 0 ? ` AS ${names[i]}` : ''}`).join(', ')}${engine === 'oracle' ? ' FROM dual' : engine === 'db2' ? ' FROM SYSIBM.SYSDUMMY1' : engine === 'hana' ? ' FROM DUMMY' : ''}`).join(' UNION ALL\n')
}

export function writeAs(block: Block, format: CopyAs, options: CopyOptions, place: CopyPlace): string {
  const { columns, rows } = block
  const { engine, table, keys } = place
  const names = uniqueNames(columns)
  const separated = (separator: string): string => {
    const line = (r: Cell[]): string => columns.map((_, i) => { const value = text(r[i]); return value === null ? options.nulls : csvField(value, separator) }).join(separator)
    return [...(options.names ? [columns.map((c) => csvField(c.name, separator)).join(separator)] : []), ...rows.map(line)].join('\n')
  }
  const objects = (one: (r: Cell[]) => string): string => (rows.length ? `[\n${rows.map((r) => `  ${one(r)},`).join('\n')}\n]` : '[]')
  switch (format) {
    case 'tsv': return separated('\t')
    case 'csv': return separated(options.separator)
    case 'text': return textTable(block, options)
    // One cell alone would come without a table.
    case 'html': return (htmlTable(block, options.names || (columns.length === 1 && rows.length === 1)) ?? formatBlock(block, 'html', engine, table).text).replace('<meta charset="utf-8">', '').replaceAll('<tr>', '\n<tr>')
    case 'lines': return rows.map((r) => columns.map((c, i) => `${c.name}: ${text(r[i]) ?? options.nulls}`).join('\n')).join('\n\n')
    case 'lists': return `[\n${[...(options.names ? [columns.map((c) => JSON.stringify(c.name)).join(', ')] : []), ...rows.map((r) => columns.map((c, i) => jsonValue(text(r[i]), c)).join(', '))].map((l) => `  [${l}]`).join(',\n')}\n]`
    case 'yaml': return rows.length ? rows.map((r) => columns.map((c, i) => `${i ? '  ' : '- '}${yamlText(names[i]!)}: ${yamlValue(text(r[i]), c)}`).join('\n')).join('\n') : '[]'
    case 'updates': return table ? updateStatements(block, keys, table, engine) : ''
    case 'deletes': return table ? deleteStatements(rows.length, keys, table, engine) : ''
    case 'select': return selectValues(block, engine)
    case 'list': return valueList(rows.map((r) => r[0]), columns[0]!, engine).text
    case 'python': return objects((r) => `{${columns.map((c, i) => `${JSON.stringify(names[i])}: ${pythonValue(jsonValue(text(r[i]), c))}`).join(', ')}}`)
    case 'javascript': return objects((r) => `{ ${columns.map((c, i) => `${isName(names[i]!) ? names[i] : JSON.stringify(names[i])}: ${jsonValue(text(r[i]), c)}`).join(', ')} }`)
    case 'php': return objects((r) => `[${columns.map((c, i) => `${phpText(names[i]!)} => ${phpValue(text(r[i]), c)}`).join(', ')}]`)
    default: return formatBlock(block, format, engine, table).text
  }
}
