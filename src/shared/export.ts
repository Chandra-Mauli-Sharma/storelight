import { rowCql } from './cassandra'
import { rowDynamo } from './dynamo'
import { elasticColumn, elasticLines, insertElastic } from './elastic'
import { insertMongo, mongoKey, mongoLiteral } from './mongo'
import { qualified, quoteIdent, typedLiteral } from './sql'
import { isClipped, type Cell, type Engine, type ExportFormat, type ResultColumn, type TableColumn, type TextFormat } from './types'

export interface RowFormatter {
  open(columns: ResultColumn[]): string
  rows(rows: Cell[][]): string
  close(): string
}

const text = (cell: Cell): string | null => (isClipped(cell) ? cell.preview : cell)

export function csvField(value: string | null, separator = ','): string {
  if (value === null) return ''
  // An empty string is quoted so that it can be told apart from NULL.
  return value === '' || value.includes('"') || value.includes(separator) || /[\r\n]/.test(value) || value !== value.trim()
    ? `"${value.replaceAll('"', '""')}"`
    : value
}

/** Two columns can share a name in a join, but a JSON object cannot repeat a key. */
export function uniqueNames(columns: ResultColumn[]): string[] {
  const used = new Set<string>()
  return columns.map(({ name }) => {
    let candidate = name
    for (let n = 2; used.has(candidate); n++) candidate = `${name}_${n}`
    used.add(candidate)
    return candidate
  })
}

function jsonValue(value: string | null, column: ResultColumn): string {
  if (value === null) return 'null'
  if (column.kind === 'boolean' && (value === 'true' || value === 'false')) return value
  if (column.kind === 'number') {
    // Numbers that JavaScript would round are kept as text.
    const n = Number(value)
    if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && value.replace(/[-.]/g, '').length <= 15 && Number.isFinite(n)) return value
  }
  if (column.kind === 'json') {
    try {
      JSON.parse(value)
      return value
    } catch {
      // Falls through to a plain string.
    }
  }
  return JSON.stringify(value)
}

export const extensionOf = (format: ExportFormat): string => (format === 'markdown' ? 'md' : format)

export function formatter(format: TextFormat, engine: Engine, table: { schema: string; name: string } | null): RowFormatter {
  let columns: ResultColumn[] = []
  let names: string[] = []
  let first = true

  if (format === 'csv') {
    return {
      open: (c) => c.map((x) => csvField(x.name)).join(',') + '\r\n',
      rows: (rows) => rows.map((r) => r.map((v) => csvField(text(v))).join(',') + '\r\n').join(''),
      close: () => '',
    }
  }
  if (format === 'markdown') {
    const line = (cells: string[]): string => `| ${cells.map((c) => c.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r?\n/g, '<br>')).join(' | ')} |\n`
    return {
      open: (c) => line(c.map((x) => x.name)) + line(c.map((x) => (x.kind === 'number' ? '---:' : '---'))),
      rows: (rows) => rows.map((r) => line(r.map((v) => text(v) ?? 'NULL'))).join(''),
      close: () => '',
    }
  }
  if (format === 'json') {
    return {
      open: (c) => {
        columns = c
        names = uniqueNames(c).map((n) => JSON.stringify(n))
        return '['
      },
      rows: (rows) =>
        rows
          .map((r) => {
            const lead = first ? '\n  ' : ',\n  '
            first = false
            return `${lead}{${r.map((v, i) => `${names[i]}: ${jsonValue(text(v), columns[i]!)}`).join(', ')}}`
          })
          .join(''),
      close: () => (first ? ']\n' : '\n]\n'),
    }
  }
  if (engine === 'mongodb') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        let out = ''
        for (let i = 0; i < rows.length; i += 100) {
          const documents = rows.slice(i, i + 100).map((r) => `  { ${r.flatMap((v, n) => (v === null ? [] : [`${mongoKey(columns[n]!.name)}: ${mongoLiteral(text(v), columns[n]!.type)}`])).join(', ')} }`)
          out += `${insertMongo(documents, { name: table?.name ?? 'exported' })};\n`
        }
        return out
      },
      close: () => '',
    }
  }
  if (engine === 'elastic') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        const detail = { name: table?.name ?? 'exported', columns: columns.map((c) => elasticColumn(c.name, c.type)) }
        let out = ''
        for (let i = 0; i < rows.length; i += 100) out += `${insertElastic(rows.slice(i, i + 100).map((r) => elasticLines(r.map(text), columns.map((c) => c.name), detail)), detail)}\n`
        return out
      },
      close: () => '',
    }
  }
  if (engine === 'cassandra' || engine === 'dynamo') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        const detail = { schema: table?.schema ?? '', name: table?.name ?? 'exported_rows', columns: columns.map((c): TableColumn => ({ ...c, nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '' })) }
        return rows.map((r) => `${(engine === 'dynamo' ? rowDynamo : rowCql)(r.map(text), columns.map((c) => c.name), detail)};\n`).join('')
      },
      close: () => '',
    }
  }
  const target = table ? qualified(table.schema, table.name, engine) : quoteIdent('exported_rows', engine)
  return {
    open: (c) => {
      columns = c
      names = c.map((x) => quoteIdent(x.name, engine))
      return ''
    },
    rows: (rows) => {
      let out = ''
      for (let i = 0; i < rows.length; i += 100) {
        const values = rows.slice(i, i + 100).map((r) => `  (${r.map((v, n) => typedLiteral(text(v), columns[n]!, engine)).join(', ')})`)
        out += `INSERT INTO ${target} (${names.join(', ')}) VALUES\n${values.join(',\n')};\n`
      }
      return out
    },
    close: () => '',
  }
}
