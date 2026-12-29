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
const panel = () => page.locator('.tab-panel[data-active]')
const editor = () => panel().getByRole('textbox', { name: 'SQL editor' })
const shot = async (name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }) }
const write = async (sql: string) => {
  await page.getByRole('button', { name: 'New query' }).click()
  await editor().click()
  await page.evaluate((text) => navigator.clipboard.writeText(text), sql)
  await page.keyboard.press('ControlOrMeta+v')
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-editing-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data') } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  await page.getByRole('main').getByRole('button', { name: 'Try sample data' }).click()
  await panel().getByRole('gridcell').first().waitFor()
})
afterAll(async () => {
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('renames the short name of a table everywhere in a query', async () => {
  await write('SELECT o.id, o.status FROM orders o WHERE o.id < 5')
  await page.keyboard.press('Home')
  for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight')
  await page.keyboard.press('F2')
  await page.getByText('All 4 places change.').waitFor()
  await shot('rename')
  await page.keyboard.type('sale')
  await expect.poll(() => editor().innerText()).toContain('SELECT sale.id, sale.status FROM orders sale WHERE sale.id < 5')
})

it('folds a part in brackets', async () => {
  await write('WITH big AS (\n  SELECT id\n  FROM orders\n)\nSELECT count(*) FROM big')
  await panel().locator('.cm-gutters').hover()
  await panel().locator('.fold-mark[data-open=true]:visible').first().click()
  await expect.poll(() => editor().innerText()).not.toContain('FROM orders')
  await shot('folded')
  await panel().locator('.fold-mark[data-open=false]:visible').first().click()
  await expect.poll(() => editor().innerText()).toContain('FROM orders')
})

it('runs the rest of a script after an error, past every other one', async () => {
  await write('SELECT 1 AS a;\nSELECT * FROM nowhere;\nSELECT 2 AS b;\nSELECT * FROM nothing;\nSELECT 3 AS c;')
  await panel().getByRole('button', { name: 'Run all' }).click()
  await panel().getByText('3 not run').waitFor()
  await shot('go-on')
  await panel().getByRole('button', { name: 'Run the other 3' }).click()
  await page.getByText('2 more ran, and 1 failed').waitFor()
  const tabs = panel().getByRole('tab', { name: /^\d\. / })
  expect(await tabs.allInnerTexts()).toEqual(['1. 1 row', '2. Error', '3. 1 row', '4. Error', '5. 1 row'])
  expect(await panel().getByRole('button', { name: /^Run the other/ }).count()).toBe(0)
})

it('goes to a column by its name, also to a hidden one', async () => {
  await page.getByRole('treeitem', { name: /^products/ }).click()
  await panel().getByRole('gridcell').first().click()
  await panel().getByRole('columnheader', { name: 'details' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Hide column' }).click()
  await panel().getByRole('gridcell').first().click()
  await page.keyboard.press('ControlOrMeta+l')
  await page.getByRole('textbox', { name: 'Go to a column' }).fill('tail')
  await shot('go-to-column')
  await page.keyboard.press('Enter')
  await panel().getByRole('columnheader', { name: 'details' }).waitFor()
  await expect.poll(() => panel().locator('[data-focused]').innerText()).toContain('black')
})

it('shows JSON as a tree', async () => {
  await panel().getByRole('button', { name: 'Value', exact: true }).click()
  await panel().getByRole('button', { name: 'Tree', exact: true }).click()
  const colour = panel().getByRole('tree', { name: 'JSON' }).getByRole('treeitem', { name: 'colour' })
  await shot('tree')
  expect(await colour.innerText()).toMatch(/colour\s+black/)
  await panel().getByRole('button', { name: 'Text', exact: true }).click()
  await panel().getByRole('textbox', { name: 'Value of details' }).waitFor()
})

it('changes the color of the app', async () => {
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('radio', { name: 'Violet' }).click()
  await shot('colors')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset['color'])).toBe('violet')
  await shot('violet')
})
