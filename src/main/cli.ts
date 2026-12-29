/** `Storelight --cli …`: answers a command in a terminal and ends, without a window. */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { app } from 'electron'
import { DbError, toErrorInfo } from '../core/errors'
import { Workspace } from '../core/workspace'
import { CLI_HELP, isStreamed, parseCli, type CliCommand } from '../shared/cli'
import { COPY_OPTIONS, writeAs } from '../shared/copyAs'
import { formatter } from '../shared/export'
import { fillParams, findParams } from '../shared/params'
import { judge, splitStatements } from '../shared/sql'
import { canBeOpen, hasSchemas, mainSchema, type ConnectionProfile, type ResultSet, type SavedQuery, type TextFormat } from '../shared/types'
import { writeExport } from './exportFile'
import { App } from './handlers'
import { newDatabase } from './openFiles'
import { Profiles } from './profiles'
import { inFolder } from './store'
import { Windows } from './windows'

type Query = Extract<CliCommand, { command: 'query' }>
const DATABASE_FILES: Record<string, 'sqlite' | 'duckdb'> = { '.sqlite': 'sqlite', '.sqlite3': 'sqlite', '.db': 'sqlite', '.db3': 'sqlite', '.duckdb': 'duckdb', '.ddb': 'duckdb' }
const DATA_FILES = ['.csv', '.tsv', '.txt', '.xlsx', '.json', '.jsonl', '.ndjson']

const say = (text: string): void => void process.stderr.write(`${text}\n`)
async function print(text: string): Promise<void> {
  if (text && !process.stdout.write(text)) await once(process.stdout, 'drain')
}
const lines = (rows: string[][]): string => {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => r[i]!.length))) ?? []
  return rows.map((r) => `${r.map((v, i) => v.padEnd(widths[i]!)).join('  ').trimEnd()}\n`).join('')
}
async function input(): Promise<string> {
  if (process.stdin.isTTY) throw new DbError('Write the query in quotes, or use --file or --saved.')
  const parts: Buffer[] = []
  for await (const part of process.stdin) parts.push(part as Buffer)
  return Buffer.concat(parts).toString('utf8')
}

/** One of the saved connections, or a file that is opened for this command alone. */
async function open(name: string, folder: string, scratch: string): Promise<Workspace> {
  const profiles = new Profiles(folder)
  const all = profiles.list()
  const found = all.filter((p) => p.name === name)
  const near = found.length ? found : all.filter((p) => p.name.toLowerCase() === name.toLowerCase())
  if (near.length > 1) throw new DbError(`There are ${near.length} connections with the name ${name}. Give one of them another name in the app.`)
  if (near[0]) {
    const secrets = await profiles.secrets(near[0].id)
    const password = process.env['STORELIGHT_PASSWORD']
    if (password !== undefined) secrets.password = password
    else if (secrets.password === undefined && !canBeOpen(near[0])) throw new DbError(`The password of ${near[0].name} is not saved. Save it in the app, or set STORELIGHT_PASSWORD.`)
    return new Workspace(near[0], secrets)
  }
  const ending = extname(name).toLowerCase()
  const path = resolve(name)
  if (!existsSync(path)) throw new DbError(`There is no connection ${name}${ending ? ', and no such file' : ''}. "storelight connections" lists the ones you have.`)
  if (DATABASE_FILES[ending]) {
    const profile: ConnectionProfile = { ...await newDatabase(scratch, name), engine: DATABASE_FILES[ending], file: path }
    return new Workspace(profile, {})
  }
  if (!DATA_FILES.includes(ending)) throw new DbError(`${name} is not a file that Storelight can open.`)
  // Read into a database in a folder that is gone when the command ends.
  const own = join(scratch, 'files')
  const reader = new App(own, new Profiles(own), new Windows(() => ({}), '', async () => {}, () => {}), () => {}, { notify: () => {}, attention: () => {} })
  const { profile, tables, problems } = await reader.openFiles([path], crypto.randomUUID())
  await reader.shutdown()
  for (const p of problems) say(`${p.file}: ${p.message}`)
  say(`${tables.length === 1 ? 'Table' : 'Tables'}: ${tables.map((t) => t.name).join(', ')}`)
  return new Workspace(profile, {})
}

async function savedQueries(folder: string): Promise<SavedQuery[]> {
  try { return JSON.parse(await readFile(inFolder(folder, 'queries.json'), 'utf8')) as SavedQuery[] } catch { return [] }
}

async function textOf(request: Query, folder: string): Promise<{ sql: string; database: string }> {
  if (request.sql !== undefined) return { sql: request.sql, database: '' }
  if (request.file !== undefined) return { sql: await readFile(request.file, 'utf8'), database: '' }
  if (request.saved === undefined) return { sql: await input(), database: '' }
  const wanted = request.saved.toLowerCase()
  const found = (await savedQueries(folder)).filter((q) => q.name.toLowerCase() === wanted || q.short?.toLowerCase() === wanted)
  if (found.length !== 1) throw new DbError(found.length ? `${found.length} saved queries have the name ${request.saved}.` : `There is no saved query ${request.saved}. "storelight queries" lists the ones you have.`)
  return found[0]!
}

async function query(request: Query, workspace: Workspace, folder: string): Promise<void> {
  const { engine, environment, name } = workspace.profile
  const text = await textOf(request, folder)
  const missing = findParams(text.sql, engine).filter((p) => !Object.hasOwn(request.values, p.name))
  if (missing.length) throw new DbError(`Give a value with --set ${missing[0]!.name}=…`)
  const sql = fillParams(text.sql, engine, Object.fromEntries(findParams(text.sql, engine).map((p) => [p.name, { kind: p.kind, text: request.values[p.name]! }])))
  const statements = splitStatements(sql, engine)
  if (!statements.length) throw new DbError('There is no query to run.')
  const changes = statements.find((s) => judge(s.sql, engine).effect !== 'read')
  if (changes && !request.write) throw new DbError(`This may change something: ${changes.sql.trim().split('\n')[0]!.slice(0, 80)}\nAdd --write if you mean it.`)
  if (changes && environment === 'production' && !request.production) throw new DbError(`${name} is a production connection. Add --production as well if you mean it.`)

  const info = await workspace.connect()
  const database = request.database || text.database || info.database
  const { output } = request
  const format = request.format ?? (process.stdout.isTTY || process.env['STORELIGHT_TTY'] ? 'table' : 'csv')
  if (statements.length === 1 && !changes && isStreamed(format)) {
    const job = new AbortController()
    const statement = statements[0]!.sql
    if (output !== undefined) {
      const { rows, note } = await writeExport({ path: resolve(output), format, engine, table: null, jobId: crypto.randomUUID() }, job, (sink) => workspace.export(database, statement, sink, job.signal))
      say(`${rows.toLocaleString('en')} ${rows === 1 ? 'row' : 'rows'} in ${output}${note ? `. ${note}` : ''}`)
      return
    }
    const out = formatter(format as TextFormat, engine, null)
    await workspace.export(database, statement, { columns: (c) => print(out.open(c)), rows: (r) => print(out.rows(r)) }, job.signal)
    return print(out.close())
  }

  if (format === 'xlsx' || format === 'parquet') throw new DbError(`${format === 'xlsx' ? 'An Excel' : 'A Parquet'} file takes the result of one query that reads.`)
  const { outcomes } = await workspace.run('cli', sql, { database, maxRows: request.max, manualCommit: false })
  const parts: string[] = []
  const put = (set: ResultSet): void => {
    const last = set.rows.length ? '\n' : ''
    if (isStreamed(format)) { const out = formatter(format as TextFormat, engine, null); parts.push(out.open(set.columns) + out.rows(set.rows) + out.close()) }
    else parts.push(`${writeAs(set, format === 'table' ? 'text' : format, { ...COPY_OPTIONS, nulls: format === 'table' ? 'NULL' : '' }, { engine, table: null, keys: [] })}${last || '\n'}`)
    if (format === 'table' || set.truncated) say(`${set.rows.length.toLocaleString('en')} ${set.rows.length === 1 ? 'row' : 'rows'}${set.truncated ? ', and there are more. --max gives you more of them' : ''}`)
  }
  for (const { results } of outcomes) {
    for (const set of results) {
      if (set.columns.length) put(set)
      else if (set.affected !== null) say(`${set.affected.toLocaleString('en')} ${set.affected === 1 ? 'row' : 'rows'} changed`)
      for (const notice of set.notices) say(notice)
    }
  }
  const all = parts.join('\n')
  if (output === undefined) await print(all)
  else if (parts.length) await writeFile(output, all, { mode: 0o600 })
  const failed = outcomes.find((o) => o.error)
  if (failed) throw new DbError(failed.error!.message, failed.error!)
}

async function tables(request: Extract<CliCommand, { command: 'tables' }>, workspace: Workspace): Promise<void> {
  const { engine } = workspace.profile
  const info = await workspace.connect()
  const database = request.database || info.database
  const schemas = hasSchemas(engine) ? (database === info.database ? info : await workspace.info(database)).schemas : [database]
  const main = hasSchemas(engine) ? mainSchema(engine, schemas) : database
  const rows: string[][] = []
  for (const schema of schemas) {
    const objects = await workspace.catalog(database, (s) => s.listObjects(schema))
    for (const o of objects) if (/table|view/.test(o.kind)) rows.push([schema === main ? o.name : `${schema}.${o.name}`, o.kind])
  }
  if (rows.length) await print(lines(rows))
  else say('There are no tables.')
}

async function answer(args: string[], folder: string, scratch: string): Promise<void> {
  const request = parseCli(args)
  if (request.command === 'help') return print(CLI_HELP)
  if (request.command === 'connections') {
    const all = new Profiles(folder).list()
    if (!all.length) return say('You have no connections yet. Open Storelight to add one.')
    return print(lines(all.toSorted((a, b) => a.name.localeCompare(b.name)).map((p) => [p.name, p.engine, p.environment, p.readOnly ? 'read-only' : ''])))
  }
  if (request.command === 'queries') {
    const [all, names] = [await savedQueries(folder), new Map(new Profiles(folder).list().map((p) => [p.id, p.name]))]
    if (!all.length) return say('You have no saved queries yet.')
    return print(lines(all.toSorted((a, b) => a.name.localeCompare(b.name)).map((q) => [q.name, names.get(q.connectionId ?? '') ?? ''])))
  }
  const workspace = await open(request.connection, folder, scratch)
  try {
    if (request.command === 'tables') await tables(request, workspace)
    else await query(request, workspace, folder)
  } finally {
    await workspace.close().catch(() => {})
  }
}

export function runCli(folder: string, args: string[]): void {
  // This process must not touch the browser profile that the app may be using.
  const scratch = mkdtempSync(join(tmpdir(), 'storelight-cli-'))
  // On Windows, the key of the saved passwords is in this file.
  const key = join(folder, 'Local State')
  if (existsSync(key)) copyFileSync(key, join(scratch, 'Local State'))
  app.setPath('sessionData', scratch)
  app.disableHardwareAcceleration()
  if (process.platform === 'darwin') app.setActivationPolicy('prohibited')
  const finish = (code: number): void => {
    try { rmSync(scratch, { recursive: true, force: true }) } catch { /* The system clears its temporary folder. */ }
    app.exit(code)
  }
  // Such as `| head`, which stops reading.
  process.stdout.on('error', () => finish(0))
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => finish(130))
  app.on('window-all-closed', () => {})
  void app.whenReady().then(() => answer(args, folder, scratch)).then(() => new Promise<void>((done) => process.stdout.write('', () => done()))).then(() => finish(0), (error: unknown) => {
    const { message, detail, hint } = toErrorInfo(error)
    say([message, detail, hint].filter(Boolean).join('\n'))
    finish(1)
  })
}
