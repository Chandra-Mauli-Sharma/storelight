import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `files-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const choose = (names: string[]) => app.evaluate(({ dialog: d }, files) => { d.showOpenDialog = (() => Promise.resolve({ canceled: files.length === 0, filePaths: files })) as never }, names.map((n) => join(folder, n)))
const open = () => page.getByRole('main').getByRole('button', { name: 'Query a file' })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-files-'))
  await writeFile(join(folder, 'Orders 2026.csv'), `id,customer,total,day\n${Array.from({ length: 5000 }, (_, i) => `${i + 1},${['Asha', 'Ben', 'Mei'][i % 3]},${(i % 90) + 0.5},2026-01-${String((i % 28) + 1).padStart(2, '0')}`).join('\n')}\n`)
  await writeFile(join(folder, 'people.json'), JSON.stringify([{ name: 'Asha', city: 'Pune' }, { name: 'Ben', city: 'Lagos' }, { name: 'Mei', city: 'Taipei' }]))
  await writeFile(join(folder, 'broken.json'), '{"a": ')
  await copyFile(join(import.meta.dirname, '../fixtures/prices.xlsx'), join(folder, 'prices.xlsx'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('leaves nothing behind when no file can be read', async () => {
  await shot('welcome')
  await choose([])
  await open().click()
  await choose(['broken.json'])
  await open().click()
  await page.locator('.toasts button').first().waitFor()
  expect(await readdir(join(folder, 'data/opened-files'))).toEqual([])
  await page.getByRole('heading', { name: 'Connect to a database' }).waitFor()
})

it('opens several files as tables of one database', async () => {
  await choose(['Orders 2026.csv', 'people.json', 'prices.xlsx', 'broken.json'])
  await open().click()
  await panel().getByRole('gridcell', { name: 'Asha' }).first().waitFor()
  await page.getByText(/^broken\.json:/).waitFor()
  await page.getByRole('treeitem', { name: /^people/ }).waitFor()
  await page.getByRole('treeitem', { name: /^prices_/ }).first().waitFor()
  await shot('open')
})

it('saves a table and a result as Parquet', async () => {
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const read = async (name: string): Promise<unknown[][]> => {
    const c = await (await DuckDBInstance.create()).connect()
    return (await c.runAndReadAll(`SELECT count(*)::VARCHAR, sum(total)::DOUBLE, any_value(typeof(day)) FROM read_parquet('${join(folder, name)}')`)).getRows()
  }
  const save = async (name: string): Promise<void> => {
    await app.evaluate(({ dialog: d }, path) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: path })) as never }, join(folder, name))
    await panel().getByRole('button', { name: 'Export' }).click()
    await page.getByRole('menuitem', { name: 'Parquet' }).click()
  }
  await save('orders.parquet')
  await page.getByText('Saved 5,000 rows to orders.parquet').waitFor()
  expect(await read('orders.parquet')).toEqual([['5000', Array.from({ length: 5000 }, (_, i) => (i % 90) + 0.5).reduce((a, b) => a + b), 'DATE']])
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill('SELECT total, day FROM orders_2026 LIMIT 3')
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByText('3 rows').first().waitFor()
  await save('three.parquet')
  await page.getByText('Saved 3 rows').waitFor()
  expect(await read('three.parquet')).toEqual([['3', 4.5, 'DATE']])
  await page.getByRole('tab', { selected: true }).getByRole('button', { name: /^Close/ }).click()
})

it('joins the files with SQL', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill('SELECT p.city, COUNT(*) AS orders, SUM(o.total) AS total FROM orders_2026 o JOIN people p ON p.name = o.customer GROUP BY p.city ORDER BY p.city')
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('gridcell', { name: 'Lagos' }).waitFor()
  expect(await panel().getByRole('gridcell', { name: '1667' }).count()).toBe(2)
  await shot('join')
})

it('adds up the selected numbers', async () => {
  await panel().getByRole('gridcell', { name: '1667' }).first().click()
  await panel().getByRole('gridcell', { name: '1666' }).click({ modifiers: ['Shift'] })
  await panel().getByText('3 values, sum 5,000, average 1,666.6667, 1,666 to 1,667').waitFor()
})

it('offers the right name after a slip of the pen, and runs the query again', async () => {
  await panel().locator('.cm-content').fill('SELECT pople.city, pople.name FROM pople ORDER BY city')
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('button', { name: 'Change pople to people' }).waitFor()
  await shot('meant')
  await panel().getByRole('button', { name: 'Change pople to people' }).click()
  await panel().getByRole('gridcell', { name: 'Taipei' }).waitFor()
  expect(await panel().locator('.cm-content').innerText()).toBe('SELECT people.city, people.name FROM people ORDER BY city')
})

it('runs a query with other keys, once they are chosen', async () => {
  const menuKeys = (label: string) => app.evaluate(({ Menu }, l) => Menu.getApplicationMenu()!.items.flatMap((i) => i.submenu?.items ?? []).find((i) => i.label === l)?.accelerator ?? null, label)
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.send('menu', 'shortcuts'))
  const d = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  const change = (name: string) => d.getByRole('button', { name: `Change the keys of ${name}`, exact: true })
  await change('Run the statement at the cursor').click()
  await page.keyboard.press(`${mod}+c`)
  await d.getByText('These keys already do something else.').waitFor()
  await shot('keys')
  await page.keyboard.press('F5')
  await expect.poll(() => change('Run the statement at the cursor').innerText()).toBe('F5')
  expect(await menuKeys('Run Current Statement')).toBe('F5')
  // Keys of another command move over, and that one has none.
  await change('Dashboards').click()
  await page.keyboard.press(`${mod}+e`)
  await d.getByText('“Explain” had these keys and has none now.').waitFor()
  expect([await menuKeys('Explain'), await menuKeys('Dashboards…')]).toEqual([null, 'CmdOrCtrl+E'])
  await change('Format SQL').click()
  await page.keyboard.press('Escape')
  await change('Format SQL').locator('.keys').waitFor()
  await d.getByRole('button', { name: 'Done' }).click()
  await d.waitFor({ state: 'detached' })
  await panel().locator('.cm-content').fill('SELECT 41 + 1 AS answer')
  await panel().locator('.cm-content').click()
  await page.keyboard.press('F5')
  await panel().getByRole('gridcell', { name: '42' }).waitFor()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.send('menu', 'shortcuts'))
  await d.getByRole('button', { name: 'Reset all' }).click()
  await d.getByRole('button', { name: 'Reset all' }).waitFor({ state: 'detached' })
  await d.getByRole('button', { name: 'Done' }).click()
  expect(await menuKeys('Run Current Statement')).toBe('CmdOrCtrl+Enter')
  await panel().locator('.cm-content').fill('SELECT p.city, COUNT(*) AS orders, SUM(o.total) AS total FROM orders_2026 o JOIN people p ON p.name = o.customer GROUP BY p.city ORDER BY p.city')
  await page.keyboard.press(`${mod}+Enter`)
  await panel().getByRole('gridcell', { name: '1667' }).first().waitFor()
})

it('moves, closes and brings back tabs', async () => {
  const names = () => page.getByRole('tab').filter({ has: page.locator('.label') }).evaluateAll((all) => all.map((t) => t.querySelector('.label')!.textContent))
  await page.getByRole('tab', { name: /^Query 1/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Duplicate' }).click()
  expect(await names()).toEqual(['orders_2026', 'Query 1', 'Query 1 copy'])
  await page.getByRole('tab', { name: /^Query 1 copy/ }).dragTo(page.getByRole('tab', { name: /^orders_2026/ }))
  expect(await names()).toEqual(['Query 1 copy', 'orders_2026', 'Query 1'])
  await page.getByRole('tab', { name: /^Query 1 copy/ }).click({ button: 'right' })
  await shot('tab-menu')
  await page.getByRole('menuitem', { name: 'Close others' }).click()
  expect(await names()).toEqual(['Query 1 copy'])
  const send = (command: string) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send('menu', c), command)
  await send('reopen-tab')
  await page.getByRole('tab', { name: /^Query 1 / }).nth(1).waitFor()
  expect(await names()).toEqual(['Query 1 copy', 'Query 1'])
  await send('reopen-tab')
  await panel().getByRole('gridcell', { name: 'Asha' }).first().waitFor()
  await send('next-tab')
  expect(await page.getByRole('tab', { selected: true }).first().textContent()).toBe('Query 1 copy')
  await send('shortcuts')
  await page.getByRole('dialog', { name: 'Keyboard shortcuts' }).getByText('Reopen closed tab').waitFor()
  await shot('shortcuts')
  await page.keyboard.press('Escape')
})

it('hides the sidebar and shows it again', async () => {
  await page.getByRole('button', { name: 'Hide the sidebar' }).click()
  await page.getByRole('navigation', { name: 'Databases' }).waitFor({ state: 'hidden' })
  await shot('no-sidebar')
  await page.getByRole('button', { name: 'Show the sidebar' }).click()
  await page.getByRole('navigation', { name: 'Databases' }).waitFor()
})

it('makes a sample database with a first query', async () => {
  while (await page.getByRole('button', { name: /^Close / }).count()) await page.getByRole('button', { name: /^Close / }).first().click()
  await page.getByRole('heading', { name: 'Recent queries' }).waitFor()
  await shot('start')
  await page.getByRole('main').getByRole('button', { name: 'Try sample data' }).click()
  await page.getByRole('tab', { name: /^Sales by month/ }).waitFor()
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('gridcell', { name: 'Kitchen' }).first().waitFor()
  await panel().getByRole('button', { name: 'Chart' }).click()
  await panel().getByRole('radio', { name: 'Line' }).or(panel().getByRole('button', { name: 'Line' })).first().waitFor()
  await shot('sample')
  await page.getByRole('treeitem', { name: /^order_totals/ }).waitFor()
})

it('shows a whole row beside the table, and undoes what was changed in it', async () => {
  await page.getByRole('treeitem', { name: /^customers/ }).click()
  await panel().getByRole('gridcell', { name: 'Ben Okafor' }).first().or(panel().getByRole('gridcell').nth(1)).first().click()
  await panel().getByRole('button', { name: 'Value', exact: true }).last().click()
  await panel().getByRole('group', { name: 'What to show' }).getByRole('button', { name: 'Row' }).click()
  const form = panel().getByRole('complementary', { name: 'Row' })
  const city = form.getByLabel(/^city/)
  const before = await city.inputValue()
  await city.fill('Oslo')
  await city.press('Enter')
  await panel().getByText('1 unsaved').waitFor()
  await panel().getByRole('gridcell', { name: 'Oslo' }).waitFor()
  await shot('row')
  await panel().getByRole('grid').focus()
  await page.keyboard.press('ControlOrMeta+z')
  await panel().getByText('1 unsaved').waitFor({ state: 'detached' })
  expect(await city.inputValue()).toBe(before)
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await panel().getByText('1 unsaved').waitFor()
  await panel().getByRole('button', { name: 'Discard' }).click()
})

it('hides a column, and leaves it out of a copy', async () => {
  await panel().getByRole('columnheader', { name: 'email' }).click({ button: 'right' })
  await shot('column-menu')
  await page.getByRole('menuitem', { name: 'Hide column' }).click()
  await panel().getByRole('columnheader', { name: 'email' }).waitFor({ state: 'detached' })
  await panel().locator('.grid-num').first().click()
  await page.keyboard.press('ControlOrMeta+c')
  const copied = await app.evaluate(({ clipboard }) => clipboard.readText())
  expect(copied).not.toContain('@example.com')
  expect(copied.split('\t')).toHaveLength(4)
  await panel().getByRole('button', { name: 'Show 1 hidden' }).click()
  await panel().getByRole('columnheader', { name: 'email' }).waitFor()
})

it('sorts from the menu of a column', async () => {
  await panel().getByRole('columnheader', { name: 'name' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Sort descending' }).click()
  await expect.poll(() => panel().getByRole('columnheader', { name: 'name' }).getAttribute('aria-sort')).toBe('descending')
})

it('finds words in the rows shown', async () => {
  await panel().getByRole('grid').focus()
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.type('berlin')
  await panel().getByText(/^1 of \d+$/).waitFor()
  await page.keyboard.press('Enter')
  await panel().getByText(/^2 of \d+$/).waitFor()
  await shot('find')
  await page.keyboard.press('Escape')
  await panel().getByRole('search').waitFor({ state: 'detached' })
})

it('keeps a pinned table at the top', async () => {
  const names = () => page.getByRole('treeitem').evaluateAll((all) => all.map((t) => t.querySelector('.label')!.textContent))
  await page.getByRole('treeitem', { name: /^products/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Pin to the top' }).click()
  await expect.poll(async () => { const all = await names(); return all.indexOf('products') < all.indexOf('customers') }).toBe(true)
  await panel().getByRole('tab', { name: 'Definition' }).click()
  await panel().locator('.sql-keyword', { hasText: 'CREATE' }).waitFor()
  await shot('definition')
})

it('deletes its copy with the connection, and never the files', async () => {
  const before = await readFile(join(folder, 'people.json'), 'utf8')
  expect((await readdir(join(folder, 'data/opened-files'))).length).toBeGreaterThan(0)
  await page.getByRole('treeitem', { name: /^Orders 2026\.csv and 3 more/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Remove' }).click()
  const d = page.getByRole('dialog', { name: /^Remove/ })
  await d.getByText('The files themselves stay as they are').waitFor()
  await d.getByRole('button', { name: 'Remove connection' }).click()
  await page.getByRole('treeitem', { name: /^Orders 2026/ }).waitFor({ state: 'detached' })
  // The sample keeps its own.
  await expect.poll(async () => (await readdir(join(folder, 'data/opened-files'))).filter((f) => f.endsWith('.sqlite')).length).toBe(1)
  expect(await readFile(join(folder, 'people.json'), 'utf8')).toBe(before)
  expect(problems).toEqual([])
})

it('puts the cursor where a dialog needs it, and leaves the words of the app alone', async () => {
  const menu = (command: string) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send('menu', c), command)
  const focused = () => page.evaluate('document.activeElement.getAttribute("aria-label") || document.activeElement.textContent')
  await menu('history')
  await expect.poll(focused).toBe('Search history')
  await page.keyboard.press('Escape')
  await menu('notebooks')
  await expect.poll(focused).toBe('New notebook')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Settings', exact: true }).first().focus()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')
  expect(await page.evaluate('getSelection().toString()')).toBe('')
})
