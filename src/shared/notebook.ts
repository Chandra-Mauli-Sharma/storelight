/** Pages of text and queries that are read from top to bottom, on one connection. */
import type { ChartConfig } from './chart'
import { formatter } from './export'
import type { Engine, ResultSet } from './types'

export interface NotebookCell {
  id: string
  kind: 'text' | 'query'
  text: string
  /** Set when the result is drawn, with the names of the columns it was made for. */
  chart?: { config: ChartConfig; columns: string[] }
}
export interface Notebook {
  id: string
  name: string
  connectionId: string | null
  database: string
  cells: NotebookCell[]
  /** It is a file in the shared folder. This tells which version of the file it was read from. */
  shared?: string
}
export const MAX_CELLS = 300
/** The most rows of a result that go into a Markdown file. */
export const WRITTEN_ROWS = 100

export const newCell = (kind: NotebookCell['kind'], text = ''): NotebookCell => ({ id: crypto.randomUUID(), kind, text })

const FENCE: Record<Engine, string> = { mysql: 'sql', postgres: 'sql', sqlite: 'sql', mssql: 'sql', clickhouse: 'sql', duckdb: 'sql', oracle: 'sql', mongodb: 'js', redis: 'redis', elastic: 'es', cassandra: 'cql', dynamo: 'partiql', cosmos: 'sql', bigquery: 'sql', snowflake: 'sql', trino: 'sql', spanner: 'sql', redshift: 'sql', databricks: 'sql', hana: 'sql', db2: 'sql', influx: 'influxql', couch: 'http', qdrant: 'http', kafka: 'sql', neo4j: 'cypher', firestore: 'js' }
const QUERY_FENCES = new Set(['sql', 'mysql', 'mariadb', 'postgres', 'postgresql', 'pgsql', 'psql', 'plpgsql', 'sqlite', 'tsql', 'mssql', 'clickhouse', 'duckdb', 'oracle', 'plsql', 'mongodb', 'mongo', 'mongosh', 'redis', 'es', 'elasticsearch', 'opensearch', 'esql', 'cql', 'cassandra', 'scylla', 'partiql', 'dynamodb', 'cosmos', 'bigquery', 'googlesql', 'snowflake', 'redshift', 'databricks', 'hana', 'db2', 'trino', 'influxql', 'influxdb', 'flux', 'couchdb', 'qdrant', 'kafka', 'cypher', 'neo4j', 'firestore'])

/** The notebook as Markdown, with the results that are there. */
export function toMarkdown(notebook: Notebook, engine: Engine, results: ReadonlyMap<string, ResultSet[]>): string {
  const parts = notebook.cells.flatMap((cell) => {
    if (cell.kind === 'text') return cell.text.trim() ? [cell.text.trim()] : []
    if (!cell.text.trim()) return []
    // A longer fence keeps a query whole that has one in a text of its own.
    const ticks = '`'.repeat(Math.max(3, ...[...cell.text.matchAll(/`{3,}/g)].map((m) => m[0].length + 1)))
    const tables = (results.get(cell.id) ?? []).filter((set) => set.columns.length).map((set) => {
      const f = formatter('markdown', engine, null)
      const rows = set.rows.slice(0, WRITTEN_ROWS)
      const more = set.rows.length > rows.length || set.truncated
      return `${(f.open(set.columns) + f.rows(rows)).trim()}${more ? `\n\n*Only the first ${rows.length} rows*` : ''}`
    })
    return [`${ticks}${FENCE[engine]}\n${cell.text.trim()}\n${ticks}`, ...tables]
  })
  return `# ${notebook.name}\n\n${parts.join('\n\n')}\n`
}

/** Reads Markdown. A block of code in a language that databases use becomes a query, and the rest stays text. */
export function fromMarkdown(markdown: string, engine: Engine | undefined): { name: string | null; cells: NotebookCell[] } {
  const cells: NotebookCell[] = []
  let lines: string[] = []
  const flush = (kind: NotebookCell['kind']): void => {
    const text = lines.join('\n').replace(/^\s*\n|\s+$/g, '')
    if (text) cells.push(newCell(kind, text))
    lines = []
  }
  /** The fence that ends the block, and whether the block is a query. */
  let open: { end: RegExp; query: boolean } | null = null
  for (const line of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (open) {
      const ends = open.end.test(line)
      if (!ends || !open.query) lines.push(line)
      if (ends) { if (open.query) flush('query'); open = null }
      continue
    }
    const fence = /^ {0,3}(`{3,})\s*([\w+-]*)[^`]*$/.exec(line)
    if (!fence) { lines.push(line); continue }
    const language = fence[2]!.toLowerCase()
    const query = QUERY_FENCES.has(language) || ((engine === 'mongodb' || engine === 'firestore') && (language === 'js' || language === 'javascript')) || ((engine === 'elastic' || engine === 'couch' || engine === 'qdrant') && (language === 'json' || language === 'http' || language === 'console'))
    if (query) flush('text')
    else lines.push(line)
    open = { end: new RegExp(`^ {0,3}\`{${fence[1]!.length},}\\s*$`), query }
  }
  flush(open?.query ? 'query' : 'text')
  // The title of the page is the name of the notebook, so it is not there twice.
  const title = cells[0]?.kind === 'text' ? /^# +(.+?)(?:\n+|$)/.exec(cells[0].text) : null
  if (!title) return { name: null, cells: cells.slice(0, MAX_CELLS) }
  const rest = cells[0]!.text.slice(title[0].length).trim()
  return { name: title[1]!.trim().slice(0, 200), cells: [...(rest ? [{ ...cells[0]!, text: rest }] : []), ...cells.slice(1)].slice(0, MAX_CELLS) }
}

export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'text' | 'quote' | 'code'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'line' }

/** The parts of a text cell. It knows the Markdown that notes use, and shows anything else as it was written. */
export function blocksOf(markdown: string): Block[] {
  const blocks: Block[] = []
  const lines = markdown.split('\n')
  const last = (): Block | undefined => blocks.at(-1)
  let gap = true
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = /^ {0,3}(`{3,})/.exec(line)
    if (fence) {
      const from = i + 1
      while (++i < lines.length && !lines[i]!.trimStart().startsWith(fence[1]!));
      blocks.push({ type: 'code', text: lines.slice(from, i).join('\n') })
      gap = true
      continue
    }
    if (!line.trim()) { gap = true; continue }
    const before = gap ? undefined : last()
    const heading = /^(#{1,6}) +(.+?)(?: +#+)?$/.exec(line)
    const item = /^\s*(?:([-*+])|\d{1,9}[.)]) +(.+)$/.exec(line)
    const quote = /^ {0,3}> ?(.*)$/.exec(line)
    if (heading) blocks.push({ type: 'heading', level: Math.min(3, heading[1]!.length) as 1 | 2 | 3, text: heading[2]! })
    else if (/^ {0,3}([-*_])(?: *\1){2,} *$/.test(line)) blocks.push({ type: 'line' })
    else if (item) {
      const list = last()
      if (list?.type === 'list' && list.ordered === !item[1]) list.items.push(item[2]!)
      else blocks.push({ type: 'list', ordered: !item[1], items: [item[2]!] })
    } else if (quote) {
      if (before?.type === 'quote') before.text += `\n${quote[1]}`
      else blocks.push({ type: 'quote', text: quote[1]! })
    } else if (before?.type === 'text') before.text += `\n${line.trim()}`
    else if (before?.type === 'list') before.items[before.items.length - 1] += `\n${line.trim()}`
    else blocks.push({ type: 'text', text: line.trim() })
    gap = false
  }
  return blocks
}

export const notebookQuestion = (words: string, present: string): string => `Write a notebook that looks into the request below, step by step. A notebook is a page with short text and queries that a person runs from top to bottom. Answer in Markdown and with nothing around it:
- Start with a title, as a heading with one #.
- Before each query, say in one or two sentences what it looks at and what to look for in its result.
- Put each query in a code block of its own, marked with its language. One statement for each, and only statements that read.
- Use 3 to 8 queries that build on each other, from an overview to the details. Return at most 200 rows from each.
- Do not guess at results, because you have not seen them.
${present ? `This is there already, so go on from it and leave out the title:\n<notebook>\n${present.slice(0, 20_000)}\n</notebook>\n` : ''}The request: ${words}`
