/** What can be written after `storelight` in a terminal. */
import type { ExportFormat } from './types'

export const FORMATS = ['table', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'sql', 'markdown', 'html', 'xml', 'xlsx', 'parquet'] as const
export type CliFormat = (typeof FORMATS)[number]
/** These are written row by row, however many there are. */
export const isStreamed = (format: CliFormat): format is ExportFormat => format !== 'table' && format !== 'tsv' && format !== 'yaml'

export type CliCommand =
  | { command: 'help' }
  | { command: 'connections' }
  | { command: 'queries' }
  | { command: 'tables'; connection: string; database: string }
  | {
    command: 'query'; connection: string; database: string
    /** One of these. Without any, the query is read from the input. */
    sql?: string; file?: string; saved?: string
    format?: CliFormat; output?: string; max: number; write: boolean; production: boolean; values: Record<string, string>
  }

export const CLI_COMMANDS = ['connections', 'queries', 'tables', 'query', 'help']

export const CLI_HELP = `Use the connections of Storelight in a terminal, without opening the app.

  storelight connections                        your connections
  storelight tables <connection>                its tables and views
  storelight queries                            the queries you saved
  storelight query <connection> "<query>"       run a query

<connection> is the name of a connection, or a file: SQLite, DuckDB, CSV, Excel or JSON.
Without a query, it is read from the input.

  -f, --file <file>        read the query from a file
  -s, --saved <name>       run a query that you saved
      --set <name=value>   the value of :name in the query. Can be given again for others
  -d, --database <name>    a database other than the one of the connection
  -o, --output <file>      write a file, whose ending says the format
      --format <format>    ${FORMATS.join(', ')}
      --max <rows>         the most rows of a table, 1000 unless you say otherwise
      --write              allow a query that changes something
      --production         allow that on a production connection too

The password comes from your keychain, where the app saved it, or from STORELIGHT_PASSWORD.

  storelight query Shop "SELECT * FROM orders WHERE status = :s" --set s=paid
  storelight query sales.csv "SELECT city, sum(total) FROM sales GROUP BY city"
  storelight query Shop --saved "Monthly sales" -o sales.xlsx
`

const LONG: Record<string, string> = { '-f': '--file', '-s': '--saved', '-d': '--database', '-o': '--output', '-h': '--help' }
const TAKES = ['--file', '--saved', '--set', '--database', '--output', '--format', '--max']
const ENDINGS: Record<string, CliFormat> = { csv: 'csv', tsv: 'tsv', json: 'json', jsonl: 'jsonl', ndjson: 'jsonl', yaml: 'yaml', yml: 'yaml', sql: 'sql', md: 'markdown', html: 'html', xml: 'xml', xlsx: 'xlsx', parquet: 'parquet', txt: 'table' }

export function parseCli(args: string[]): CliCommand {
  const plain: string[] = []
  const given = new Map<string, string>()
  const values: Record<string, string> = Object.create(null) as Record<string, string>
  const flags = new Set<string>()
  let ended = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (ended || !/^-[a-z-]/.test(arg)) { plain.push(arg); continue }
    if (arg === '--') { ended = true; continue }
    // A query can start with a comment.
    if (/^--\s/.test(arg)) { plain.push(arg); continue }
    const at = arg.startsWith('--') ? arg.indexOf('=') : -1
    const name = LONG[arg] ?? (at < 0 ? arg : arg.slice(0, at))
    if (name === '--help' || name === '--write' || name === '--production') { flags.add(name); continue }
    if (!TAKES.includes(name)) throw new Error(`There is no option ${name}.`)
    const value = at < 0 ? args[++i] : arg.slice(at + 1)
    if (value === undefined) throw new Error(`${name} needs a value.`)
    if (name === '--set') {
      const is = value.indexOf('=')
      if (is < 1) throw new Error('Write --set name=value.')
      values[value.slice(0, is).replace(/^:/, '')] = value.slice(is + 1)
    } else if (given.has(name)) throw new Error(`${name} is there twice.`)
    else given.set(name, value)
  }
  const [command, connection, sql, ...more] = plain
  if (flags.has('--help') || command === undefined || command === 'help') return { command: 'help' }
  if (command === 'connections' || command === 'queries') return { command }
  if (command !== 'tables' && command !== 'query') throw new Error(`There is no command ${command}.`)
  if (!connection) throw new Error('Name a connection, or a file. "storelight connections" lists the ones you have.')
  const database = given.get('--database') ?? ''
  if (command === 'tables') return { command, connection, database }
  if (more.length) throw new Error('Put the query in quotes, so that it arrives as one.')
  if ([sql, given.get('--file'), given.get('--saved')].filter((v) => v !== undefined).length > 1) throw new Error('Give one query: in quotes, with --file or with --saved.')
  const output = given.get('--output')
  const format = given.get('--format') ?? (output === undefined ? undefined : ENDINGS[/\.(\w+)$/.exec(output)?.[1]?.toLowerCase() ?? ''])
  if (output !== undefined && !format) throw new Error(`Say with --format how to write ${output}.`)
  if (format !== undefined && !(FORMATS as readonly string[]).includes(format)) throw new Error(`There is no format ${format}. Choose from ${FORMATS.join(', ')}.`)
  if (format === 'xlsx' && output === undefined) throw new Error('An Excel file needs a name. Add --output file.xlsx.')
  if (format === 'parquet' && output === undefined) throw new Error('A Parquet file needs a name. Add --output file.parquet.')
  const max = given.get('--max') ?? '1000'
  if (!/^\d{1,6}$/.test(max) || max === '0') throw new Error('--max takes a whole number, up to 999999.')
  return {
    command, connection, database, max: Number(max), write: flags.has('--write'), production: flags.has('--production'), values,
    ...(sql === undefined || sql === '-' ? {} : { sql }), ...(given.has('--file') ? { file: given.get('--file')! } : {}), ...(given.has('--saved') ? { saved: given.get('--saved')! } : {}),
    ...(format === undefined ? {} : { format: format as CliFormat }), ...(output === undefined ? {} : { output }),
  }
}
