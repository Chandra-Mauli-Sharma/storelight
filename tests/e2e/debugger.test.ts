import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mainWindow } from './window'

const DB = `debug_app_${process.pid}`
const SERVER = 'postgresql://postgres:testpw@127.0.0.1:54323'
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const panel = () => page.locator('.tab-panel[data-active]')
const shot = async (name: string): Promise<void> => { if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/debugger-${name}.png` }) }
const ask = async (database: string, ...statements: string[]): Promise<Record<string, unknown>[]> => {
  const client = new pg.Client(`${SERVER}/${database}`)
  await client.connect()
  try {
    let rows: Record<string, unknown>[] = []
    for (const sql of statements) ({ rows } = await client.query<Record<string, unknown>>(sql))
    return rows
  } finally { await client.end() }
}
const here = () => panel().locator('.debug-source [data-here]')
const value = (name: string) => panel().getByRole('region', { name: 'Values' }).getByRole('row', { name: new RegExp(`^${name}`) }).getByRole('cell')

beforeAll(async () => {
  await ask('postgres', `CREATE DATABASE ${DB}`)
  await ask(DB, 'CREATE TABLE orders (id int PRIMARY KEY, total numeric, discount numeric)', 'INSERT INTO orders VALUES (1, 1200, 0), (2, 300, 0)',
    `CREATE FUNCTION discount_for(amount numeric) RETURNS numeric LANGUAGE plpgsql AS $$
DECLARE
  rate numeric := 0.05;
BEGIN
  IF amount > 1000 THEN
    rate := 0.10;
  END IF;
  RETURN round(amount * rate, 2);
END $$`,
    `CREATE FUNCTION give_discounts(lowest numeric) RETURNS int LANGUAGE plpgsql AS $$
DECLARE
  o orders;
  given int := 0;
  less numeric;
BEGIN
  FOR o IN SELECT * FROM orders WHERE total >= lowest ORDER BY id LOOP
    less := discount_for(o.total);
    UPDATE orders SET discount = less WHERE id = o.id;
    given := given + 1;
  END LOOP;
  RAISE NOTICE '% orders are cheaper now', given;
  RETURN given;
END $$`)
  folder = await mkdtemp(join(tmpdir(), 'db-client-debugger-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await ask('postgres', `DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('goes through a function line by line', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel('Paste a connection URL').fill(`${SERVER}/${DB}`)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByLabel('Save password').uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByRole('treeitem', { name: /^give_discounts/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Go through line by line…' }).click()
  await panel().getByText('it is not added to this database').waitFor()
  await ask(DB, 'CREATE EXTENSION pldbgapi')
  await panel().getByRole('button', { name: 'Check again' }).click()

  await panel().getByRole('button', { name: 'Stop at line 9' }).click()
  await shot('before')
  await panel().getByRole('button', { name: 'Start' }).click()
  const values = page.getByRole('dialog', { name: 'Value for this query' })
  await values.getByLabel(':lowest').fill('200')
  await values.getByRole('button', { name: 'Run', exact: true }).click()
  await vi.waitFor(async () => expect(await here().innerText()).toContain('FOR o IN SELECT'), { timeout: 8000 })
  expect(await value('lowest').innerText()).toBe('200')

  await page.keyboard.press('F10')
  await vi.waitFor(async () => expect(await here().innerText()).toContain('less := discount_for'))
  await page.keyboard.press('F11')
  await vi.waitFor(async () => expect(await here().innerText()).toContain('IF amount > 1000'))
  expect(await panel().getByRole('region', { name: 'Calls' }).getByRole('button').allInnerTexts()).toEqual([expect.stringContaining('discount_for'), expect.stringContaining('give_discounts')])
  await page.keyboard.press('F10')
  await vi.waitFor(async () => expect(await here().innerText()).toContain('rate := 0.10'))
  await shot('inside')

  await page.keyboard.press('F8')
  await vi.waitFor(async () => expect(await here().innerText()).toContain('UPDATE orders'))
  expect(await value('less').innerText()).toBe('120.00')
  await value('less').getByRole('button').click()
  await panel().getByLabel('New value of less').fill('7 * 2')
  await panel().getByLabel('New value of less').press('Enter')
  await vi.waitFor(async () => expect(await value('less').innerText()).toBe('14'))
  await shot('changed')
  await panel().getByRole('button', { name: 'Go on' }).click()
  await vi.waitFor(async () => expect(await value('given').innerText()).toBe('1'))
  await panel().getByRole('button', { name: 'Go on' }).click()
  const result = panel().getByRole('region', { name: 'Result' })
  await result.getByText('What it changed is taken back.').waitFor()
  expect(await result.getByRole('cell').innerText()).toBe('2')
  await panel().getByText('2 orders are cheaper now').waitFor()
  await shot('ended')
  expect(await ask(DB, 'SELECT sum(discount)::text AS all FROM orders')).toEqual([{ all: '0' }])

  // Closing the tab lets the function go, which waits at a line then.
  await panel().getByRole('button', { name: 'Start' }).click()
  await values.getByRole('button', { name: 'Run', exact: true }).click()
  await here().waitFor()
  await page.getByRole('button', { name: 'Close give_discounts, line by line' }).click()
  await vi.waitFor(async () => expect(await ask(DB, `SELECT 1 FROM pg_stat_activity WHERE datname = '${DB}' AND application_name = 'Storelight debugger'`)).toEqual([]), { timeout: 8000 })
  expect(problems).toEqual([])
})
