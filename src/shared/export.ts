import { insertKafka, KAFKA_COLUMNS, kafkaLine } from './kafka'
import { rowCql } from './cassandra'
import { cypherColumn, cypherRow, insertCypher, NODES } from './cypher'
import { FIRE_TYPES, fireColumn, fireLine, insertFirestore } from './firestore'
import { couchColumn, couchKind, couchLine, insertCouch } from './couch'
import { insertQdrant, qdrantColumn, qdrantKind, qdrantLine } from './qdrant'
import { influxColumn, rowLine } from './influx'
import { cosmosColumn, cosmosKind, insertCosmos, rowCosmos } from './cosmos'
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

export function jsonValue(value: string | null, column: ResultColumn): string {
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

/** XML has no way to write most control characters, and HTML shows none of them. */
export const marked = (value: string): string => value.toWellFormed().replace(/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '\ufffd').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const PAGE_STYLE = `:root { color-scheme: light dark; } body { margin: 24px; font: 14px/1.45 system-ui, sans-serif; } h1 { font-size: 18px; } table { border-collapse: collapse; } th, td { padding: 6px 12px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); text-align: left; vertical-align: top; white-space: pre-wrap; overflow-wrap: anywhere; } thead th { position: sticky; top: 0; background: Canvas; } .n { text-align: right; font-variant-numeric: tabular-nums; } i { opacity: .55; }`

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
  if (format === 'html') {
    const name = marked(table?.name ?? 'Rows')
    const side = (i: number): string => (columns[i]!.kind === 'number' ? ' class="n"' : '')
    return {
      open: (c) => {
        columns = c
        return `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width">\n<title>${name}</title>\n<style>${PAGE_STYLE}</style>\n</head>\n<body>\n<h1>${name}</h1>\n<table>\n<thead><tr>${c.map((x, i) => `<th scope="col"${side(i)}>${marked(x.name)}</th>`).join('')}</tr></thead>\n<tbody>\n`
      },
      rows: (rows) => rows.map((r) => `<tr>${r.map((v, i) => { const value = text(v); return `<td${side(i)}>${value === null ? '<i>NULL</i>' : marked(value)}</td>` }).join('')}</tr>\n`).join(''),
      close: () => '</tbody>\n</table>\n</body>\n</html>\n',
    }
  }
  if (format === 'xml') {
    return {
      // A column can have any name, which an element cannot.
      open: (c) => { names = c.map((x) => marked(x.name).replace(/[\t\n\r]/g, (k) => `&#${k.charCodeAt(0)};`)); return `<?xml version="1.0" encoding="UTF-8"?>\n<rows${table ? ` table="${marked(table.name)}"` : ''}>\n` },
      rows: (rows) => rows.map((r) => `  <row>${r.map((v, i) => { const value = text(v); return value === null ? `<field name="${names[i]}" null="true"/>` : `<field name="${names[i]}">${marked(value).replaceAll('\r', '&#13;')}</field>` }).join('')}</row>\n`).join(''),
      close: () => '</rows>\n',
    }
  }
  if (format === 'jsonl') {
    return {
      open: (c) => {
        columns = c
        names = uniqueNames(c).map((n) => JSON.stringify(n))
        return ''
      },
      // A JSON value can be written on several lines, and here a line is a row.
      rows: (rows) => rows.map((r) => `{${r.map((v, i) => `${names[i]}: ${jsonValue(text(v), columns[i]!).replace(/[\r\n]+/g, ' ')}`).join(', ')}}\n`).join(''),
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
  if (engine === 'neo4j') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        const detail = { schema: table?.schema ?? NODES, name: table?.name ?? 'Exported', columns: columns.map((c) => cypherColumn(c.name, c.type)) }
        const names = columns.map((c) => c.name)
        let out = ''
        for (let i = 0; i < rows.length; i += 500) out += `${insertCypher(names, rows.slice(i, i + 500).map((r) => cypherRow(r.map(text), names, detail)), detail)};\n`
        return out
      },
      close: () => '',
    }
  }
  if (engine === 'firestore') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        // What comes from another database has types of its own.
        const own = (c: ResultColumn): string => (FIRE_TYPES.includes(c.type) ? c.type : c.kind === 'number' ? 'number' : c.kind === 'boolean' ? 'boolean' : c.kind === 'json' ? 'map' : c.kind === 'temporal' ? 'timestamp' : c.kind === 'other' ? '' : 'string')
        const names = columns.map((c) => c.name)
        const place = { schema: '', name: table?.name ?? 'exported', kind: 'table' as const, indexes: [], foreignKeys: [], referencedBy: [], rowKey: [] }
        const typed = { ...place, columns: columns.map((c) => fireColumn(c.name, own(c))) }
        const plain = { ...place, columns: columns.map((c) => fireColumn(c.name, 'string')) }
        let out = ''
        for (let i = 0; i < rows.length; i += 100) {
          out += `${insertFirestore(rows.slice(i, i + 100).map((r) => {
            const cells = r.map(text)
            // A value that Firestore has no such type for, such as a time without a day, stays a text.
            try { return fireLine(cells, names, typed) } catch { return fireLine(cells, names, plain) }
          }))};\n`
        }
        return out
      },
      close: () => '',
    }
  }
  if (engine === 'kafka') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        const names = columns.map((c) => c.name)
        // Where a message is comes from the server it goes to.
        const kept = names.every((n) => KAFKA_COLUMNS.includes(n)) && names.includes('value') ? names.filter((n) => n !== 'offset' && n !== 'partition') : names
        const at = kept.map((n) => names.indexOf(n))
        let out = ''
        for (let i = 0; i < rows.length; i += 100) out += `${insertKafka(rows.slice(i, i + 100).map((r) => kafkaLine(at.map((x) => text(r[x]!)), kept, (n) => columns.find((c) => c.name === n)!.kind)), kept, { name: table?.name ?? 'exported' })};\n`
        return out
      },
      close: () => '',
    }
  }
  if (engine === 'qdrant') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        const detail = { name: table?.name ?? 'exported', columns: columns.map((c) => qdrantColumn(c.name, c.type, { kind: qdrantKind(c.type) === 'text' ? c.kind : qdrantKind(c.type) })) }
        let out = ''
        for (let i = 0; i < rows.length; i += 100) out += `${insertQdrant(rows.slice(i, i + 100).map((r) => qdrantLine(r.map(text), columns.map((c) => c.name), detail)), detail)}\n`
        return out
      },
      close: () => '',
    }
  }
  if (engine === 'couch') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        const detail = { name: table?.name ?? 'exported', columns: columns.map((c) => couchColumn(c.name, c.type, { kind: couchKind(c.type) === 'text' ? c.kind : couchKind(c.type) })) }
        let out = ''
        for (let i = 0; i < rows.length; i += 500) out += `${insertCouch(rows.slice(i, i + 500).map((r) => couchLine(r.map(text), columns.map((c) => c.name), detail)), detail)}\n`
        return out
      },
      close: () => '',
    }
  }
  if (engine === 'cosmos') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        const own = (c: ResultColumn): string => (cosmosKind(c.type) !== 'other' || c.type === 'mixed' ? c.type : c.kind === 'number' ? 'number' : c.kind === 'boolean' ? 'boolean' : c.kind === 'json' ? 'object' : 'string')
        const detail = { name: table?.name ?? 'exported', columns: columns.map((c) => cosmosColumn(c.name, own(c), { generated: c.name === '_ts' || c.name === '_etag' })) }
        let out = ''
        for (let i = 0; i < rows.length; i += 100) out += `${insertCosmos(rows.slice(i, i + 100).map((r) => rowCosmos(r.map(text), columns.map((c) => c.name), detail)), detail)};\n`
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
  if (engine === 'influx') {
    return {
      open: (c) => { columns = c; return '' },
      rows: (rows) => {
        // Whoever reads the result of a query cannot tell a tag from a text any more.
        const detail = { name: table?.name ?? 'exported_rows', columns: columns.map((c) => influxColumn(c.name, /^(?:time|tag|float|integer|unsigned|boolean)$/.test(c.type) ? c.type : c.kind === 'number' ? 'float' : c.kind === 'boolean' ? 'boolean' : c.name === 'time' ? 'time' : 'string')) }
        return rows.map((r) => `${rowLine(r.map(text), columns.map((c) => c.name), detail)}\n`).join('')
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
