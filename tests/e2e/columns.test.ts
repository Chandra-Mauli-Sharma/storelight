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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `columns-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const heads = (): Promise<string[]> => panel().getByRole('columnheader').evaluateAll((all) => all.map((e) => e.getAttribute('aria-label') ?? ''))
const cell = (row: number, col: number) => panel().locator('.grid-row').nth(row).getByRole('gridcell').nth(col)
const head = (name: string) => panel().getByRole('columnheader', { name, exact: true })
const dialog = () => page.getByRole('dialog', { name: 'Columns' })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-columns-'))
  const { DuckDBInstance } = await import('@duckdb/node-api')
  const db = await DuckDBInstance.create(join(folder, 'shop.duckdb'))
  const connection = await db.connect()
  await connection.run(`CREATE TABLE people (id INTEGER PRIMARY KEY, name VARCHAR, city VARCHAR, age INTEGER); INSERT INTO people VALUES (1, 'Asha', 'Pune', 31), (2, 'Ben', 'Berlin', 28)`)
  connection.closeSync()
  db.closeSync()
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByLabel('Paste a connection URL').fill(`duckdb://${join(folder, 'shop.duckdb')}`)
  await d.getByLabel('Paste a connection URL').press('Enter')
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('treeitem', { name: /^people/ }).click()
  await cell(0, 0).waitFor()
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('moves a column by its name, and saves an edit to the right one', async () => {
  await head('city').dragTo(head('id'))
  await expect.poll(heads).toEqual(['city', 'id', 'name', 'age'])
  expect(await cell(0, 0).textContent()).toBe('Pune')
  await cell(0, 0).dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Delhi')
  await page.keyboard.press('Enter')
  // An edit stays with its column when that moves on.
  await head('city').dragTo(head('name'))
  await expect.poll(heads).toEqual(['id', 'name', 'city', 'age'])
  await head('age').dragTo(head('id'))
  await expect.poll(heads).toEqual(['age', 'id', 'name', 'city'])
  expect(await cell(0, 3).getAttribute('data-dirty')).toBe('')
  expect(await cell(0, 3).textContent()).toBe('Delhi')
  await panel().getByRole('button', { name: 'Review and save' }).click()
  const review = page.getByRole('dialog').last()
  await review.getByText('Delhi').first().waitFor()
  await review.getByRole('button', { name: /^Save/ }).click()
  await panel().getByRole('button', { name: 'Review and save' }).waitFor({ state: 'detached' })
  await expect.poll(() => cell(0, 3).textContent()).toBe('Delhi')
  // Copying follows what is seen. The rows are read again after saving, which lets go of the selection.
  await expect.poll(async () => {
    await cell(0, 0).click()
    await cell(0, 3).click({ modifiers: ['Shift'] })
    await page.keyboard.press('ControlOrMeta+c')
    return app.evaluate(({ clipboard }) => clipboard.readText())
  }).toBe('31\t1\tAsha\tDelhi')
})

it('hides and keeps columns from one list, and remembers it for the table', async () => {
  await head('name').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Choose columns…' }).click()
  await page.waitForTimeout(SHOTS ? 400 : 0)
  await shot('list')
  await dialog().getByRole('checkbox', { name: 'name' }).uncheck()
  await dialog().getByRole('button', { name: 'Move city up' }).click()
  await dialog().getByRole('button', { name: 'Keep city in sight at the left' }).click()
  await dialog().getByText('3 of 4 shown').waitFor()
  await dialog().getByRole('button', { name: 'Done' }).click()
  expect((await heads()).toSorted()).toEqual(['age', 'city', 'id'])
  expect(await panel().locator('.grid-head .grid-kept').getByRole('columnheader').count()).toBe(1)
  await page.keyboard.press('ControlOrMeta+w')
  await page.getByRole('treeitem', { name: /^people/ }).click()
  await cell(0, 0).waitFor()
  expect((await heads()).toSorted()).toEqual(['age', 'city', 'id'])
  await panel().getByRole('button', { name: 'View' }).click()
  await page.getByRole('menuitem', { name: 'Choose columns…' }).click()
  await dialog().getByLabel('Find a column').fill('a')
  await dialog().getByRole('checkbox', { name: 'All' }).check()
  await dialog().getByRole('button', { name: 'Back to the start' }).click()
  await dialog().getByRole('button', { name: 'Done' }).click()
  await expect.poll(heads).toEqual(['id', 'name', 'city', 'age'])
})

it('moves columns of a result, with its sorting and its edits', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill('SELECT id, name, age FROM people')
  await page.keyboard.press('ControlOrMeta+Enter')
  await cell(0, 0).waitFor()
  await head('age').click()
  await expect.poll(() => cell(0, 1).textContent()).toBe('Ben')
  await head('age').dragTo(head('id'))
  await expect.poll(heads).toEqual(['age', 'id', 'name'])
  expect(await head('age').getAttribute('aria-sort')).toBe('ascending')
  expect(await cell(0, 2).textContent()).toBe('Ben')
  await panel().getByText('Double-click to edit people').waitFor()
  await cell(0, 2).dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('Bea')
  await page.keyboard.press('Enter')
  await head('name').dragTo(head('age'))
  await page.getByText('Save or discard your changes first').waitFor()
  await panel().getByRole('button', { name: 'Review and save' }).click()
  await page.getByRole('dialog').last().getByRole('button', { name: /^Save/ }).click()
  await panel().getByRole('button', { name: 'Review and save' }).waitFor({ state: 'detached' })
  await expect.poll(async () => (await panel().locator('.grid-row').allTextContents()).join()).toContain('Bea')
  await shot('result')
  expect(problems).toEqual([])
})
