import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const LONG = `start ${'long text '.repeat(40_000)}end`
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `copying-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const cell = (row: number, col: number) => panel().locator('.grid-row').nth(row).getByRole('gridcell').nth(col)
const text = () => app.evaluate(({ clipboard }) => clipboard.readText())
const html = () => app.evaluate(async ({ clipboard }) => { for (const item of await clipboard.read()) if (item.types.includes('text/html')) return (await item.getType('text/html')).text(); return '' })
const select = async (from: [number, number], to: [number, number]): Promise<void> => { await cell(...from).click(); await cell(...to).click({ modifiers: ['Shift'] }) }
const run = async (sql: string): Promise<void> => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill(sql)
  await page.keyboard.press('ControlOrMeta+Enter')
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-copying-'))
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const db = await DuckDBInstance.create(join(folder, 'shop.duckdb'))
  const connection = await db.connect()
  await connection.run(`CREATE TABLE people (id INTEGER PRIMARY KEY, name VARCHAR, code VARCHAR, note VARCHAR); INSERT INTO people VALUES (1, 'Asha', '007', NULL), (2, 'Ben', '1-2', ''), (3, 'Mei', '+49', 'a' || chr(10) || 'b'), (4, 'Asha', '9', '${LONG}')`)
  connection.closeSync()
  db.closeSync()
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await app.evaluate(({ dialog: d }, file) => { d.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [file] })) as never }, join(folder, 'shop.duckdb'))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('copies a block as text and as a table', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel('Paste a connection URL').fill(`duckdb://${join(folder, 'shop.duckdb')}`)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^people/ }).click()
  await cell(0, 0).waitFor()
  await select([0, 0], [1, 2])
  await page.keyboard.press('ControlOrMeta+c')
  await page.getByText('Copied 2 rows of 3 columns').waitFor()
  await expect.poll(text).toBe('1\tAsha\t007\n2\tBen\t1-2')
  expect(await html()).toMatch(/<td style="mso-number-format:'\\@'">007<\/td>/)
  await page.keyboard.press('ControlOrMeta+Shift+C')
  await expect.poll(text).toBe('id\tname\tcode\n1\tAsha\t007\n2\tBen\t1-2')
  expect(await html()).toContain('>code</th>')
})

it('pastes into another cell without losing NULL, an empty text or a line break', async () => {
  await select([0, 3], [2, 3])
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(text).toBe('\n\n"a\nb"')
  await cell(0, 1).click()
  await page.keyboard.press('ControlOrMeta+v')
  await panel().getByText('3 unsaved').waitFor()
  expect(await cell(0, 1).textContent()).toBe('NULL')
  expect(await cell(1, 1).textContent()).toBe('')
  expect(await cell(2, 1).textContent()).toBe('a ⏎ b')
  await panel().getByRole('button', { name: 'Discard' }).click()
  await cell(0, 1).getByText('Asha').waitFor()
})

it('copies updates, a list and the values of a column', async () => {
  await select([0, 1], [1, 2])
  await cell(1, 2).click({ button: 'right' })
  await shot('menu')
  await page.getByRole('menuitem', { name: 'Copy as SQL updates' }).click()
  await expect.poll(text).toBe(`UPDATE "main"."people" SET "name" = 'Asha', "code" = '007' WHERE "id" = 1;\nUPDATE "main"."people" SET "name" = 'Ben', "code" = '1-2' WHERE "id" = 2;`)
  await select([0, 1], [3, 1])
  await cell(3, 1).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy as a list for IN (…)' }).click()
  await expect.poll(text).toBe(`('Asha', 'Ben', 'Mei')`)
  await page.getByText('Copied 3 different values').waitFor()
  await cell(0, 0).click({ button: 'right' })
  expect(await page.getByRole('menuitem', { name: 'Copy as SQL updates' }).count()).toBe(0)
  await page.getByRole('menuitem', { name: 'Copy', exact: true }).click()
  await expect.poll(text).toBe('1')
  await panel().getByRole('columnheader', { name: 'name' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Copy its values' }).click()
  await expect.poll(text).toBe('Asha\nBen\nMei\nAsha')
})

it('reads a large value in full before it is copied', async () => {
  await cell(3, 3).click()
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(async () => (await text()).length).toBe(LONG.length)
  expect(await text()).toBe(LONG)
})

it('copies every row from below the table', async () => {
  await run('SELECT id, name FROM people ORDER BY id LIMIT 2')
  await cell(0, 0).waitFor()
  await panel().getByRole('button', { name: 'Copy', exact: true }).click()
  await shot('button')
  await page.getByRole('menuitem', { name: 'Copy with column names' }).click()
  await expect.poll(text).toBe('id\tname\n1\tAsha\n2\tBen')
  expect(await html()).toContain('<td>Ben</td>')
  await panel().getByRole('button', { name: 'Copy', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Copy as JSON' }).click()
  await expect.poll(text).toContain('{"id": 1, "name": "Asha"}')
  expect(problems).toEqual([])
})

const view = async (name: string): Promise<void> => { await panel().locator('.statusbar button[title="Show the rows in another way"]').click(); await page.getByRole('menuitemradio', { name, exact: true }).or(page.getByRole('menuitem', { name, exact: true })).click() }

it('shows a preview of every format, and remembers the last one', async () => {
  await page.getByRole('tab', { name: /^people/ }).click()
  await cell(0, 0).waitFor()
  await select([0, 0], [1, 2])
  await cell(1, 2).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'More ways to copy…' }).click()
  const d = page.getByRole('dialog', { name: 'Copy as' })
  await d.getByRole('radio', { name: 'YAML' }).click()
  await expect.poll(() => d.getByLabel('Preview').textContent()).toBe('- id: 1\n  name: Asha\n  code: "007"\n- id: 2\n  name: Ben\n  code: "1-2"')
  await d.getByRole('radio', { name: 'CSV' }).click()
  await d.getByLabel('Separator').selectOption(';')
  await shot('dialog')
  await d.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect.poll(text).toBe('id;name;code\n1;Asha;007\n2;Ben;1-2')
  await panel().getByRole('button', { name: 'Copy', exact: true }).click()
  await page.getByRole('menuitem', { name: 'More ways to copy…' }).click()
  expect(await d.getByRole('radio', { name: 'CSV' }).getAttribute('aria-checked')).toBe('true')
  await d.getByRole('radio', { name: 'SQL deletes' }).click()
  await d.getByRole('button', { name: 'Copy', exact: true }).click()
  await expect.poll(text).toBe('DELETE FROM "main"."people" WHERE "id" = 1;\nDELETE FROM "main"."people" WHERE "id" = 2;')
})

it('shows rows side by side, as cards and as text', async () => {
  await view('Rows side by side')
  await panel().getByRole('columnheader', { name: 'Row 2' }).waitFor()
  expect(await panel().getByRole('columnheader').allTextContents()).toEqual(['Column', 'Row 1', 'Row 2'])
  await panel().getByLabel('Only what differs').check()
  await shot('beside')
  await view('Cards')
  await panel().getByRole('listitem').first().getByText('007').dblclick()
  await expect.poll(text).toBe('007')
  await shot('cards')
  await view('Text')
  await panel().getByLabel('Format').selectOption('json')
  expect(JSON.parse(await panel().getByLabel('Rows as text').inputValue())[1]).toEqual({ id: 2, name: 'Ben', code: '1-2', note: '' })
  await shot('text')
  await view('Table')
  await view('Taller rows')
  await expect.poll(async () => (await cell(0, 0).boundingBox())!.height).toBeGreaterThan(60)
  await shot('tall')
  await view('Rows of one line')
})

it('copies the cells that are picked, and not the text that is selected in the query above', async () => {
  await run('SELECT id, name FROM people ORDER BY id')
  await cell(0, 0).waitFor()
  await panel().locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('ControlOrMeta+Enter')
  await cell(1, 1).click()
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(text).toBe('Ben')
  await select([0, 0], [1, 1])
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(text).toBe('1\tAsha\n2\tBen')
  // Back in the query, its own text is copied again.
  await panel().locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('ControlOrMeta+c')
  await expect.poll(text).toBe('SELECT id, name FROM people ORDER BY id')
})

it('keeps a column in sight, and reads a time and a token', async () => {
  await run(`SELECT 1767225600 AS made, 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJBc2hhIiwiZXhwIjoxNzY3MjI1NjAwfQ.x' AS token, ${Array.from({ length: 30 }, (_, i) => `'value ${i}' AS column_${i}`).join(', ')}`)
  await panel().getByRole('columnheader', { name: 'made' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Keep in sight at the left' }).click()
  const place = async () => (await panel().getByRole('columnheader', { name: 'made' }).boundingBox())!.x
  const before = await place()
  await panel().getByRole('grid').evaluate((g) => { g.scrollLeft = 1500 })
  await expect.poll(() => panel().getByRole('columnheader', { name: 'token' }).count()).toBe(0)
  expect(await place()).toBe(before)
  await shot('kept')
  await panel().getByRole('button', { name: 'Value', exact: true }).click()
  await panel().getByRole('gridcell', { name: '1767225600' }).click()
  await panel().getByLabel('Also reads as').getByText(/^202[56]-/).waitFor()
  await panel().getByRole('grid').evaluate((g) => { g.scrollLeft = 0 })
  await panel().getByRole('gridcell', { name: /^eyJ/ }).click()
  await panel().getByLabel('Also reads as').getByText('"sub": "Asha"').waitFor()
  await shot('token')
  expect(problems).toEqual([])
})
