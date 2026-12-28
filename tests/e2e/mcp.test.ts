import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const electron = createRequire(import.meta.url)('electron') as unknown as string
const flags = process.platform === 'linux' ? ['--no-sandbox'] : []
let app: ElectronApplication
let page: Page
let folder: string
let client: Client
let env: Record<string, string>
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }) }

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ bad: boolean; text: string }> {
  const result = await client.callTool({ name, arguments: args })
  return { bad: result.isError === true, text: (result.content as { text: string }[])[0]!.text }
}
const share = async (access: string, name = 'Shop'): Promise<void> => {
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.getByLabel(`Access to ${name}`).selectOption(access)
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-mcp-e2e-'))
  env = { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, HOME: folder, XDG_CONFIG_HOME: join(folder, 'config') }
  app = await _electron.launch({ args: ['.', ...flags, '--password-store=basic'], env })
  page = await mainWindow(app)
  page.setDefaultTimeout(10_000)
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel(/^Host/).fill('mysql://root:testpw@127.0.0.1:33061/')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByLabel('Save password in the keychain').uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const p = page.getByRole('dialog', { name: /^Connect to/ })
  await p.getByLabel(/^Password for/).fill('testpw')
  await p.getByLabel('Save in the keychain').uncheck()
  await p.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('button', { name: 'New query' }).click()
  await page.locator('.cm-content').click()
  await page.keyboard.insertText('DROP DATABASE IF EXISTS mcp_e2e; CREATE DATABASE mcp_e2e; CREATE TABLE mcp_e2e.notes (id int AUTO_INCREMENT PRIMARY KEY, body text); INSERT INTO mcp_e2e.notes (body) VALUES (\'one\'), (REPEAT(\'x\', 5000));')
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Shift+Enter`)
  await page.getByRole('dialog', { name: 'Run this statement?' }).getByRole('button', { name: 'Run it' }).click()
  await page.getByRole('tab', { name: /2 changed/ }).waitFor()
})
afterAll(async () => {
  await client?.close().catch(() => {})
  await app?.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true })
})

it('is off until the person turns it on', async () => {
  const bridge = spawn(electron, ['.', ...flags, '--mcp'], { env })
  let errors = ''
  bridge.stderr.on('data', (b: Buffer) => { errors += b.toString() })
  expect(await new Promise((r) => bridge.on('exit', r))).toBe(1)
  expect(errors).toContain('turn on MCP')
})

it('connects a real MCP client through the command shown in the app', async () => {
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.waitForTimeout(250)
  await shot('12-mcp-off')
  await page.getByRole('button', { name: 'Turn on MCP' }).click()
  await page.getByText(/claude mcp add/).waitFor()
  expect((await stat(join(folder, 'mcp.sock'))).mode & 0o777).toBe(0o600)

  client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(new StdioClientTransport({ command: electron, args: ['.', ...flags, '--mcp'], env, stderr: 'ignore' }))
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
    'check_database', 'create_dashboard', 'create_notebook', 'describe_table', 'execute_statement', 'execute_together', 'explain_query', 'find_value', 'get_schema', 'list_connections', 'list_schemas', 'list_tables', 'open_query_in_app', 'run_query', 'saved_queries', 'summarize_column',
  ])
  expect(JSON.parse((await call('list_connections')).text)).toEqual([])
  expect((await call('run_query', { connection: 'Shop', sql: 'SELECT 1' })).bad).toBe(true)
})

it('reads, and only reads, once a connection is shared', async () => {
  await share('read')
  const listed = await call('list_connections')
  expect(listed.text).toContain('Reads only')
  expect(listed.text).not.toContain('testpw')
  expect(listed.text).not.toContain('words_of_the_user')
  // A word that the person explained is known to every AI tool that may use the connection.
  const [shop] = JSON.parse(listed.text) as { id: string }[]
  const saved = await page.evaluate((id) => (window as unknown as { bridge: { request(name: string, args: unknown[]): Promise<{ ok: boolean }> } }).bridge.request('saveMeanings', [id, [{ word: 'Fresh note', means: 'a note with an id over 1' }]]), shop!.id)
  expect(saved.ok).toBe(true)
  expect(JSON.parse((await call('list_connections')).text)).toMatchObject([{ words_of_the_user: { 'Fresh note': 'a note with an id over 1' } }])
  expect((await call('list_tables', { connection: 'shop', database: 'mcp_e2e' })).text).toContain('notes')
  expect((await call('describe_table', { connection: 'Shop', database: 'mcp_e2e', table: 'notes' })).text).toContain('"primary_key":true')
  const result = JSON.parse((await call('run_query', { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT * FROM notes ORDER BY id' })).text)
  expect(result.rows[0]).toEqual(['1', 'one'])
  expect(result).toMatchObject({ row_count: 2, shortened_values: true })
  for (const sql of ['DELETE FROM notes', 'SELECT 1; SELECT 2', 'SELECT SLEEP(5)']) expect((await call('run_query', { connection: 'Shop', database: 'mcp_e2e', sql })).bad).toBe(true)
  expect((await call('execute_statement', { connection: 'Shop', database: 'mcp_e2e', sql: 'DELETE FROM notes', reason: 'x' })).text).toContain('reading only')
  expect((await call('run_query', { connection: 'Shop', sql: 'SELECT nope' })).text).toContain('nope')
  expect((await call('run_query', { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT n.bdoy FROM notes n' })).text).toContain('Did you mean body instead of bdoy?')
  expect((await call('run_query', { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT * FROM noets' })).text).toContain('Did you mean notes instead of noets?')
})

it('explains a query without running it, and finds a value in every table', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e' }
  const plan = await call('explain_query', { ...shop, sql: "SELECT * FROM notes WHERE body = 'one'" })
  expect(plan.bad, plan.text).toBe(false)
  expect(plan.text).toContain('"reads_whole_table":true')
  for (const sql of ['ANALYZE SELECT * FROM notes', 'EXPLAIN ANALYZE SELECT 1', 'FORMAT=TREE SELECT 1', 'DELETE FROM notes', 'SELECT 1; DELETE FROM notes', 'SELECT SLEEP(5)', 'WITH a AS (SELECT 1) DELETE FROM notes']) {
    expect((await call('explain_query', { ...shop, sql })).bad, sql).toBe(true)
  }
  expect(JSON.parse((await call('find_value', { ...shop, value: 'one' })).text)).toEqual({ schema: 'mcp_e2e', tables_searched: 1, found: [{ table: 'notes', column: 'body', rows: 1 }] })
  expect(JSON.parse((await call('find_value', { ...shop, value: 'xxx' })).text).found).toEqual([])
  expect(JSON.parse((await call('find_value', { ...shop, value: 'xxx', contains: true })).text).found).toMatchObject([{ column: 'body', rows: 1 }])
})

it('shows the whole database, sums up a column and checks up', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e' }
  expect(JSON.parse((await call('get_schema', shop)).text)).toEqual({ schema: 'mcp_e2e', tables: 1, text: 'notes(id int key, body text)' })
  expect(JSON.parse((await call('summarize_column', { ...shop, table: 'notes', column: 'id' })).text)).toMatchObject({ rows: 2, empty: 0, different: 2, lowest: '1', highest: '2' })
  expect((await call('summarize_column', { ...shop, table: 'notes', column: 'nope' })).bad).toBe(true)
  expect(JSON.parse((await call('check_database', shop)).text)).toMatchObject({ schema: 'mcp_e2e', tables: 1, findings: [] })
  expect(JSON.parse((await call('saved_queries')).text)).toEqual({ queries: [] })
})

it('offers ready-made prompts, and the schema as a resource', async () => {
  expect((await client.listPrompts()).prompts.map((p) => p.name).sort()).toEqual(['check-up', 'dashboard', 'explore', 'faster-query'])
  expect(JSON.stringify((await client.getPrompt({ name: 'explore', arguments: { connection: 'Shop' } })).messages)).toContain('get_schema')
  const { resources } = await client.listResources()
  expect(resources.map((r) => r.name)).toEqual(['Shop schema'])
  // This connection has no default database, and the answer says what is missing.
  await expect(client.readResource({ uri: resources[0]!.uri })).rejects.toThrow(/Name a database/)
})

it('makes a dashboard that opens in the app, and none when a query fails', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e' }
  const bad = await call('create_dashboard', { ...shop, name: 'Broken', cards: [{ title: 'Fine', sql: 'SELECT 1' }, { title: 'Wipe', sql: 'DELETE FROM notes' }] })
  expect(bad).toMatchObject({ bad: true, text: expect.stringContaining('Wipe') as string })
  const made = await call('create_dashboard', { ...shop, name: 'Notes at a glance', cards: [{ title: 'How many', sql: 'SELECT COUNT(*) AS n FROM notes' }, { title: 'All', sql: 'SELECT id FROM notes', show: 'table' }] })
  expect(JSON.parse(made.text)).toEqual({ name: 'Notes at a glance', cards: [{ title: 'How many', shown_as: 'number' }, { title: 'All', shown_as: 'table' }] })
  await page.getByRole('tab', { name: /^Notes at a glance/, selected: true }).waitFor()
  await page.getByText('How many', { exact: true }).waitFor()
  expect(JSON.parse(await readFile(join(folder, 'dashboards.json'), 'utf8')).map((d: { name: string }) => d.name)).toEqual(['Notes at a glance'])
})

it('hands over a notebook, which runs nothing by itself', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e', name: 'What the notes say' }
  expect(await call('create_notebook', { ...shop, markdown: 'Only words' })).toMatchObject({ bad: true, text: expect.stringContaining('```sql') as string })
  const made = await call('create_notebook', { ...shop, markdown: '# Notes\n\nHow many there are:\n\n```sql\nSELECT COUNT(*) AS n FROM notes\n```' })
  expect(JSON.parse(made.text)).toEqual({ name: 'What the notes say', queries: 1 })
  await page.getByRole('tab', { name: /^What the notes say/, selected: true }).waitFor()
  const cells = page.locator('.tab-panel:not([hidden]) .cell')
  await cells.first().getByText('How many there are:').waitFor()
  expect(await cells.count()).toBe(2)
  expect(await page.locator('.tab-panel:not([hidden]) .cell-results').count()).toBe(0)
})

it('adds itself to the settings of other apps, and leaves the rest of them alone', async () => {
  const claude = join(folder, 'config', 'Claude', 'claude_desktop_config.json')
  await mkdir(join(folder, 'config', 'Claude'), { recursive: true })
  await writeFile(claude, JSON.stringify({ theme: 'dark', mcpServers: { files: { command: 'x' } } }))
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  const item = page.getByRole('listitem', { name: 'Claude Desktop' })
  await item.getByRole('button', { name: 'Add' }).click()
  await item.getByText(/^Added/).waitFor()
  const added = JSON.parse(await readFile(claude, 'utf8'))
  expect(added).toMatchObject({ theme: 'dark', mcpServers: { files: { command: 'x' }, storelight: { args: expect.arrayContaining(['--mcp']) as unknown } } })
  await item.getByRole('button', { name: 'Remove' }).click()
  await item.getByRole('button', { name: 'Add' }).waitFor()
  expect(JSON.parse(await readFile(claude, 'utf8'))).toEqual({ theme: 'dark', mcpServers: { files: { command: 'x' } } })
  await page.getByRole('listitem', { name: 'Cursor' }).getByText('Not found on this computer').waitFor()

  await writeFile(claude, '{ // mine\n}')
  await item.getByRole('button', { name: 'Add' }).click()
  await page.getByText(/could not be read as JSON/).waitFor()
  expect(await readFile(claude, 'utf8')).toBe('{ // mine\n}')
})

it('changes data only after the person approves', async () => {
  await share('approve')
  const insert = { connection: 'Shop', database: 'mcp_e2e', sql: "INSERT INTO notes (body) VALUES ('from ai')", reason: 'Add the note you asked for' }
  const declined = call('execute_statement', insert)
  const d = page.getByRole('dialog', { name: /wants to change Shop/ })
  await d.getByText("INSERT INTO notes (body) VALUES ('from ai')").waitFor()
  expect(await d.locator('.affects').count()).toBe(0)
  await page.waitForTimeout(250)
  await shot('14-approval')
  await d.getByRole('button', { name: 'Decline' }).click()
  expect(await declined).toMatchObject({ bad: true, text: expect.stringContaining('did not approve') as string })
  const count = { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT COUNT(*) FROM notes' }
  expect(JSON.parse((await call('run_query', count)).text).rows).toEqual([['2']])

  const allowed = call('execute_statement', insert)
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect(await allowed).toMatchObject({ bad: false, text: expect.stringContaining('"rows_changed":1') as string })
  expect(JSON.parse((await call('run_query', count)).text).rows).toEqual([['3']])

  // The person sees which rows a change would reach.
  const update = call('execute_statement', { ...insert, sql: "UPDATE notes SET body = 'changed' WHERE id < 3" })
  await d.getByText('Changes 2 rows.').waitFor()
  await d.getByRole('cell', { name: 'one changed', exact: true }).waitFor()
  // Working that out changes nothing.
  expect(JSON.parse((await call('run_query', { ...count, sql: 'SELECT body FROM notes WHERE id = 1' })).text).rows).toEqual([['one']])
  await page.waitForTimeout(250)
  await shot('14-affects')
  await d.getByRole('button', { name: 'Decline' }).click()
  await update

  // Giving up in the AI tool also closes the question in the app.
  const stop = new AbortController()
  const abandoned = client.callTool({ name: 'execute_statement', arguments: insert }, { signal: stop.signal })
  await d.waitFor()
  stop.abort()
  await expect(abandoned).rejects.toThrow()
  await d.waitFor({ state: 'detached' })
})

it('lets small changes through for a while when the person says so, and undoes them', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e', reason: 'Tidy up' }
  const d = page.getByRole('dialog', { name: /wants to change Shop/ })
  const first = call('execute_statement', { ...shop, sql: "UPDATE notes SET body = 'first' WHERE id = 1" })
  await d.getByLabel(/Also allow its other small changes to Shop for 15 minutes/).check()
  await shot('14-trust')
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect((await first).bad).toBe(false)
  // No question this time.
  expect((await call('execute_statement', { ...shop, sql: "UPDATE notes SET body = 'second' WHERE id = 1" })).bad).toBe(false)
  expect((await call('execute_statement', { ...shop, sql: 'DELETE FROM notes WHERE id = 1' })).bad).toBe(false)
  // What reaches further is still asked about.
  for (const sql of ['DELETE FROM notes', 'DROP TABLE notes', 'INSERT INTO notes (body) SELECT body FROM notes', "UPDATE notes SET body = SLEEP(1) WHERE id = 2"]) {
    const asked = call('execute_statement', { ...shop, sql })
    await d.getByRole('button', { name: 'Decline' }).click()
    expect((await asked).text, sql).toContain('did not approve')
    await d.waitFor({ state: 'detached' })
  }
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  const trust = page.getByText(/may make small changes to Shop until/)
  await trust.waitFor()
  const recent = page.getByRole('region', { name: 'Recent activity' })
  await recent.getByRole('listitem').filter({ hasText: 'DELETE FROM notes WHERE id = 1' }).getByRole('button', { name: 'Undo' }).click()
  await page.getByRole('dialog', { name: /^Undo what/ }).getByRole('button', { name: 'Undo the change' }).click()
  await recent.getByText('Undone').waitFor()
  await shot('14-trusted')
  expect(JSON.parse((await call('run_query', { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT body FROM notes WHERE id = 1' })).text).rows).toEqual([['second']])
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await trust.waitFor({ state: 'detached' })
  const again = call('execute_statement', { ...shop, sql: "UPDATE notes SET body = 'one' WHERE id = 1" })
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect((await again).bad).toBe(false)
})

it('rehearses a change of an AI tool, and saves exactly what the person saw', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e', reason: 'Tidy up' }
  const d = page.getByRole('dialog', { name: /wants to change Shop/ })
  const body = async (): Promise<unknown> => JSON.parse((await call('run_query', { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT body FROM notes WHERE id = 1' })).text).rows
  const change = { ...shop, sql: "UPDATE notes SET body = CONCAT(body, '!') WHERE id = 1" }
  const first = call('execute_statement', change)
  await d.getByRole('button', { name: 'Rehearse it and show every row' }).click()
  await d.getByRole('region', { name: 'notes' }).getByText('one!').waitFor()
  await shot('14-rehearsed')
  expect(await body()).toEqual([['one']])
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect(await first).toMatchObject({ bad: false, text: expect.stringContaining('"rows_changed":1') as string })
  expect(await body()).toEqual([['one!']])

  // The row changes between the look and the answer.
  const second = call('execute_statement', change)
  await d.getByRole('button', { name: 'Rehearse it and show every row' }).click()
  await d.getByRole('region', { name: 'notes' }).getByText('one!!').waitFor()
  const { createConnection } = await import('mysql2/promise')
  const other = await createConnection({ host: '127.0.0.1', port: 33061, user: 'root', password: 'testpw', database: 'mcp_e2e' })
  await other.query("UPDATE notes SET body = 'one' WHERE id = 1")
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect(await second).toMatchObject({ bad: true, text: expect.stringContaining('Nothing was saved') as string })
  expect(await body()).toEqual([['one']])
  await other.end()
})

it('makes several changes together, after one question', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e', reason: 'Swap the two notes' }
  const look = { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT body FROM notes WHERE id < 3 ORDER BY id' }
  const bodies = async (): Promise<unknown> => JSON.parse((await call('run_query', look)).text).rows
  const before = await bodies()
  const statements = ["UPDATE notes SET body = 'left' WHERE id = 1", "UPDATE notes SET body = 'right' WHERE id = 2"]
  for (const wrong of ['DROP TABLE notes', 'SELECT 1', 'COMMIT', 'DELETE FROM notes; DELETE FROM notes']) expect((await call('execute_together', { ...shop, statements: [statements[0], wrong] })).text, wrong).toContain('Statement 2')
  const d = page.getByRole('dialog', { name: /wants to change Shop/ })
  const declined = call('execute_together', { ...shop, statements })
  await d.getByText('2 changes that are saved together, or not at all:').waitFor()
  expect(await d.getByText('Changes 1 row.').count()).toBe(2)
  await page.waitForTimeout(250)
  await shot('14-together')
  await d.getByRole('button', { name: 'Decline' }).click()
  expect((await declined).text).toContain('did not approve')
  await d.waitFor({ state: 'detached' })
  const failing = call('execute_together', { ...shop, statements: [statements[0], 'INSERT INTO notes (id) VALUES (2)'] })
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect((await failing).text).toContain('Nothing was changed.')
  await d.waitFor({ state: 'detached' })
  expect(await bodies()).toEqual(before)
  const allowed = call('execute_together', { ...shop, statements })
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect(JSON.parse((await allowed).text)).toEqual({ saved: true, statements: [{ rows_changed: 1 }, { rows_changed: 1 }] })
  expect(await bodies()).toEqual([['left'], ['right']])
  await page.getByRole('region', { name: 'Recent activity' }).getByRole('listitem').filter({ hasText: "'right'" }).first().getByRole('button', { name: 'Undo' }).click()
  await page.getByRole('dialog', { name: /^Undo what/ }).getByRole('button', { name: 'Undo the change' }).click()
  await expect.poll(bodies).toEqual(before)
})

it('takes out a row that an AI tool added, and reports on all of it', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e', reason: 'Add it for asha' }
  const count = async (): Promise<unknown> => JSON.parse((await call('run_query', { ...shop, sql: 'SELECT COUNT(*) FROM notes' })).text).rows
  const before = await count()
  const adding = call('execute_statement', { ...shop, sql: "INSERT INTO notes (body) VALUES ('for asha')" })
  await page.getByRole('dialog', { name: /wants to change Shop/ }).getByRole('button', { name: 'Allow', exact: true }).click()
  expect((await adding).text).toContain('"rows_changed":1')
  const recent = page.getByRole('region', { name: 'Recent activity' })
  await recent.getByRole('listitem').filter({ hasText: "'for asha'" }).getByRole('button', { name: 'Undo' }).click()
  const undo = page.getByRole('dialog', { name: /^Undo what/ })
  await undo.getByText('This takes out the rows that were added').waitFor()
  await undo.getByRole('button', { name: 'Undo the change' }).click()
  await expect.poll(count).toEqual(before)

  await recent.getByRole('button', { name: 'Report' }).click()
  const d = page.getByRole('dialog', { name: 'Report of AI activity' })
  await d.getByRole('status').getByText(/\d+ changes \(\d+ undone\), \d+ declined by you/).waitFor()
  await d.getByRole('row').filter({ hasText: 'INSERT INTO notes (body) VALUES (?)' }).filter({ hasText: 'Approved, then undone' }).first().waitFor()
  await page.waitForTimeout(250)
  await shot('14-report')
  const path = join(folder, 'activity.md')
  await app.evaluate(({ dialog: o }, filePath) => { o.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath })) as never }, path)
  await d.getByRole('button', { name: 'Save as Markdown' }).click()
  await expect.poll(() => readFile(path, 'utf8').catch(() => '')).toContain('Values in the statements were left out.')
  expect(await readFile(path, 'utf8')).not.toContain('asha')
  await d.getByLabel(/^Include the values/).check()
  await d.getByLabel('Show').selectOption({ label: 'What was declined, refused or failed' })
  await d.getByRole('row').filter({ hasText: 'Declined' }).first().waitFor()
  await rm(path)
  await d.getByRole('button', { name: 'Save as Markdown' }).click()
  await expect.poll(() => readFile(path, 'utf8').catch(() => '')).toContain('did not approve')
  await d.getByRole('button', { name: 'Close' }).click()
})

it('replays what an AI tool did, and goes back to before any step', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e', reason: 'Tidy the notes' }
  const bodies = async (): Promise<unknown> => JSON.parse((await call('run_query', { ...shop, sql: 'SELECT id, body FROM notes WHERE id < 3 ORDER BY id' })).text).rows
  const before = await bodies()
  for (const sql of ["UPDATE notes SET body = 'first try' WHERE id = 1", "UPDATE notes SET body = 'second try' WHERE id < 3"]) {
    const changing = call('execute_statement', { ...shop, sql })
    await page.getByRole('dialog', { name: /wants to change Shop/ }).getByRole('button', { name: 'Allow', exact: true }).click()
    expect((await changing).text).toContain('rows_changed')
  }
  expect(await bodies()).not.toEqual(before)
  await page.getByRole('region', { name: 'Recent activity' }).getByRole('button', { name: 'Replay' }).click()
  const d = page.getByRole('dialog', { name: 'Replay what an AI did' })
  const steps = d.getByRole('list', { name: 'Steps' }).getByRole('button')
  await steps.first().waitFor()
  const [first, second, last] = (await steps.count().then((n) => [n - 3, n - 2, n - 1])) as [number, number, number]
  await steps.nth(last).click()
  await d.getByRole('region', { name: 'What it saw' }).getByRole('cell', { name: 'second try' }).first().waitFor()
  await steps.nth(last).press('ArrowUp')
  await d.getByRole('region', { name: `Step ${second + 1}` }).getByText('What it changed in notes').waitFor()
  await d.getByRole('button', { name: 'Previous' }).click()
  await d.getByRole('region', { name: `Step ${first + 1}` }).getByText('first try').first().waitFor()
  await d.getByText('Its reason: “Tidy the notes”').waitFor()
  await page.waitForTimeout(250)
  await shot('14-replay')
  await d.getByRole('button', { name: 'Undo from here on' }).click()
  const sure = page.getByRole('dialog', { name: `Go back to before step ${first + 1}?` })
  await sure.getByText('This undoes 2 changes in Shop').waitFor()
  await sure.getByRole('button', { name: 'Undo 2 changes' }).click()
  await steps.nth(first).getByText('Changed, then undone').waitFor()
  await steps.nth(second).getByText('Changed, then undone').waitFor()
  await d.getByRole('contentinfo').or(d).getByRole('button', { name: 'Close' }).last().click()
  expect(await bodies()).toEqual(before)
})

it('keeps to the limits that the person sets', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e' }
  await page.getByRole('button', { name: 'Set limits' }).click()
  const d = page.getByRole('dialog', { name: 'Limits for AI tools' })
  await d.getByLabel('Most rows in one answer').selectOption('10')
  await d.getByLabel('Look for a value in every table').uncheck()
  await shot('14-limits')
  await d.getByRole('button', { name: 'Save' }).click()
  await page.getByText('Up to 10 rows at once, off: look for a value in every table').waitFor()
  await expect.poll(async () => (await call('find_value', { ...shop, value: 'one' })).text).toContain('turned find_value off')
  expect(JSON.parse((await call('run_query', { ...shop, max_rows: 500, sql: 'SELECT a.id FROM notes a, notes b, notes c' })).text)).toMatchObject({ row_count: 10, more_rows: true })
  await page.getByRole('button', { name: 'Limits are set' }).click()
  await d.getByRole('button', { name: 'Remove all limits' }).click()
  await d.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await call('find_value', { ...shop, value: 'one' })).bad).toBe(false)
})

it('keeps one tool to its own rules', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e', reason: 'Tidy up' }
  const rules = page.getByRole('dialog', { name: 'Rules for each AI tool' })
  const form = page.getByRole('dialog', { name: /^(?:New rule|Rule for)/ })
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.getByRole('button', { name: 'Rules for each AI tool' }).click()
  await rules.getByRole('button', { name: 'Add a rule' }).click()
  await form.getByLabel('AI tool').selectOption('test-client')
  await form.getByLabel('Changes').selectOption({ label: 'Up to 1 row at once, if you allow it' })
  await form.getByLabel('Rows in one answer').selectOption('10')
  await form.getByLabel('Columns it never sees').fill('body')
  await shot('14-rule')
  await form.getByRole('button', { name: 'Done' }).click()
  await rules.getByText('Changes up to 1 row at once, gets up to 10 rows at once, never sees body').waitFor()
  await shot('14-rules')
  await rules.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await call('run_query', { ...shop, sql: 'SELECT body FROM notes' })).text).toContain('keeps body private')
  expect(JSON.parse((await call('run_query', { ...shop, max_rows: 500, sql: 'SELECT a.id FROM notes a, notes b, notes c' })).text)).toMatchObject({ row_count: 10 })
  // Too many are refused without a question.
  expect((await call('execute_statement', { ...shop, sql: 'DELETE FROM notes WHERE id > 0' })).text).toContain('at most 1 row at once')
  expect((await call('execute_statement', { ...shop, sql: 'CREATE TABLE extra (id int)' })).text).toContain('change only rows')
  // What cannot be told before is counted while it runs, and taken back.
  const d = page.getByRole('dialog', { name: /wants to change Shop/ })
  const copy = call('execute_statement', { ...shop, sql: 'INSERT INTO notes (id) SELECT id + 1000 FROM notes' })
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect((await copy).text).toContain('nothing was saved')
  const count = async (): Promise<unknown> => JSON.parse((await call('run_query', { ...shop, sql: 'SELECT count(*) FROM notes WHERE id > 1000' })).text).rows
  expect(await count()).toEqual([['0']])
  const one = call('execute_statement', { ...shop, sql: 'INSERT INTO notes (id) VALUES (1001)' })
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect((await one).bad).toBe(false)
  expect(await count()).toEqual([['1']])
  const gone = call('execute_statement', { ...shop, sql: 'DELETE FROM notes WHERE id = 1001' })
  await d.getByRole('button', { name: 'Allow', exact: true }).click()
  expect((await gone).bad).toBe(false)

  await page.getByRole('button', { name: 'Rules for each AI tool' }).click()
  await rules.getByRole('listitem', { name: 'test-client' }).getByRole('button', { name: 'Change' }).click()
  await form.getByLabel('Keep it out of Storelight').check()
  await form.getByRole('button', { name: 'Done' }).click()
  await rules.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await call('list_connections')).text).toContain('does not let this AI tool')
  expect((await call('saved_queries')).bad).toBe(true)
  await page.getByRole('button', { name: 'Rules for each AI tool' }).click()
  await rules.getByRole('button', { name: 'Remove the rule for test-client' }).click()
  await rules.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await call('list_connections')).bad).toBe(false)
})

it('keeps private columns and tables out of every answer', async () => {
  const shop = { connection: 'Shop', database: 'mcp_e2e' }
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.getByRole('button', { name: 'Keep parts of Shop private' }).click()
  const d = page.getByRole('dialog', { name: 'Keep parts of Shop private' })
  await d.getByLabel(/^Columns/).fill('body')
  await page.waitForTimeout(250)
  await shot('15-private')
  await d.getByRole('button', { name: 'Save' }).click()
  await page.getByText('1 private').waitFor()
  await expect.poll(async () => (await call('get_schema', shop)).text).toContain('notes(id int key)')
  expect(JSON.parse((await call('run_query', { ...shop, sql: 'SELECT * FROM notes ORDER BY id LIMIT 1' })).text)).toMatchObject({ columns: [{ name: 'id' }], rows: [['1']] })
  for (const sql of ['SELECT * FROM notes a, notes b', 'SELECT body FROM notes', 'SELECT id FROM notes WHERE body = 1']) expect((await call('run_query', { ...shop, sql })).bad, sql).toBe(true)
  expect(JSON.parse((await call('run_query', { ...shop, sql: 'SELECT id FROM notes ORDER BY id LIMIT 1' })).text).rows).toEqual([['1']])
  expect((await call('describe_table', { ...shop, table: 'notes' })).text).not.toContain('body')
  expect((await call('summarize_column', { ...shop, table: 'notes', column: 'body' })).bad).toBe(true)
  expect(JSON.parse((await call('find_value', { ...shop, value: 'one' })).text).found).toEqual([])
  expect((await call('explain_query', { ...shop, sql: 'SELECT id FROM notes WHERE body = 1' })).bad).toBe(true)
  expect((await call('execute_statement', { ...shop, sql: 'DELETE FROM notes WHERE body = 1', reason: 'x' })).bad).toBe(true)
  expect((await call('create_dashboard', { ...shop, name: 'x', cards: [{ title: 'x', sql: 'SELECT body FROM notes' }] })).bad).toBe(true)
  await page.getByRole('button', { name: 'Keep parts of Shop private' }).click()
  await d.getByLabel(/^Columns/).fill('')
  await d.getByLabel(/^Whole tables/).fill('Notes')
  await d.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => JSON.parse((await call('list_tables', shop)).text).objects).toEqual([])
  expect((await call('describe_table', { ...shop, table: 'notes' })).bad).toBe(true)
  await page.getByRole('button', { name: 'Keep parts of Shop private' }).click()
  await d.getByLabel(/^Whole tables/).fill('')
  await d.getByRole('button', { name: 'Save' }).click()
  await expect.poll(async () => (await call('run_query', { ...shop, sql: 'SELECT * FROM notes' })).bad).toBe(false)
})

it('opens a query in the app, and keeps everything in history', async () => {
  await call('open_query_in_app', { connection: 'Shop', database: 'mcp_e2e', sql: 'SELECT body FROM notes -- check me', title: 'Notes check' })
  await page.getByRole('tab', { name: /^Notes check/, selected: true }).waitFor()
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.getByText('test-client connected').waitFor()
  await page.getByRole('region', { name: 'Recent activity' }).getByText('SELECT COUNT(*) FROM notes').first().waitFor()
  await page.waitForTimeout(250)
  await shot('13-mcp')
  await page.getByRole('button', { name: 'History' }).click()
  await page.getByRole('dialog', { name: 'History' }).getByText('test-client').first().waitFor()
  await page.keyboard.press('Escape')
})

it('still serves tools that speak the older protocol', async () => {
  const socket = net.connect(join(folder, 'mcp.sock'))
  const lines: string[] = []
  let rest = ''
  socket.on('data', (b: Buffer) => { const parts = (rest + b.toString()).split('\n'); rest = parts.pop()!; lines.push(...parts) })
  const send = (m: object): void => void socket.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old-client', version: '1' } } })
  send({ method: 'notifications/initialized' })
  send({ id: 2, method: 'tools/call', params: { name: 'list_connections', arguments: {} } })
  await expect.poll(() => lines.length, { timeout: 5000 }).toBeGreaterThanOrEqual(2)
  expect(JSON.parse(lines[0]!).result.protocolVersion).toBe('2025-06-18')
  expect(lines[1]).toContain('Shop')
  socket.destroy()
})

it('reads SQL Server, and refuses a change hidden behind a read', async () => {
  await page.getByRole('button', { name: 'New connection' }).first().click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel(/^Host/).fill('sqlserver://sa:Test-pw-1@127.0.0.1:14331/master')
  await d.getByLabel('Name', { exact: true }).fill('Billing')
  await d.getByLabel('Save password in the keychain').uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const p = page.getByRole('dialog', { name: /^Connect to/ })
  await p.getByLabel(/^Password for/).fill('Test-pw-1')
  await p.getByLabel('Save in the keychain').uncheck()
  await p.getByRole('button', { name: 'Connect' }).click()
  await p.waitFor({ state: 'detached' })
  await share('read', 'Billing')
  expect((await call('list_connections')).text).toContain('Microsoft SQL Server')
  // The password is taken a moment before the connection is there.
  await expect.poll(async () => (await call('list_schemas', { connection: 'Billing' })).text, { timeout: 8000 }).toContain('dbo')
  expect((await call('list_tables', { connection: 'Billing' })).text).toContain('spt_monitor')
  expect(JSON.parse((await call('run_query', { connection: 'Billing', sql: 'SELECT CAST(1.10 AS decimal(9,2)) AS n' })).text).rows).toEqual([['1.10']])
  expect((await call('explain_query', { connection: 'Billing', sql: 'SELECT * FROM dbo.spt_monitor' })).text).toMatch(/spt_monitor/)
  expect((await call('explain_query', { connection: 'Billing', sql: 'SELECT 1 DELETE FROM dbo.spt_monitor' })).bad).toBe(true)
  expect(JSON.parse((await call('run_query', { connection: 'Billing', sql: 'SELECT COUNT(*) FROM dbo.spt_monitor' })).text).rows).toEqual([['1']])
  for (const sql of ['SELECT 1 DELETE FROM dbo.spt_monitor', "SELECT 1 EXEC sp_who", 'SELECT 1 COMMIT']) expect((await call('run_query', { connection: 'Billing', sql })).bad, sql).toBe(true)
})

it('cuts everyone off when it is turned off', async () => {
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.getByRole('switch').uncheck()
  // The switch moves at once, and the server stops a moment later.
  await expect.poll(() => stat(join(folder, 'mcp.sock')).then(() => true, () => false)).toBe(false)
  await expect(call('list_connections')).rejects.toThrow()
  expect(JSON.parse(await readFile(join(folder, 'ai-access.json'), 'utf8')).enabled).toBe(false)
})
