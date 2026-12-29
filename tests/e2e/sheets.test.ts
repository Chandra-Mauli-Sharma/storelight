import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { BOOK, sheetsServer } from '../sheetsServer'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
let server: Awaited<ReturnType<typeof sheetsServer>>
const problems: string[] = []
const LINK = `https://docs.google.com/spreadsheets/d/${BOOK}/edit#gid=0`
const panel = () => page.locator('.tab-panel[data-active]')
const dialog = (name: string) => page.getByRole('dialog', { name })
const shot = async (name: string): Promise<void> => { if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/sheets-${name}.png` }) }

beforeAll(async () => {
  server = await sheetsServer()
  server.tab('Sheet1')
  folder = await mkdtemp(join(tmpdir(), 'db-client-sheets-'))
  await writeFile(join(folder, 'key.json'), server.keyFile)
  await writeFile(join(folder, 'shop.sqlite'), '')
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, STORELIGHT_SHEETS_SERVER: server.url } })
  await app.evaluate(({ shell }) => { shell.openExternal = async (url) => { (globalThis as { opened?: string }).opened = url } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  app?.process().kill()
  await server?.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('sends a result to a tab of a spreadsheet, and opens it', async () => {
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'SQLite' }).click()
  await d.getByLabel('Name', { exact: true }).fill('Shop')
  await d.getByLabel('Database file').fill(join(folder, 'shop.sqlite'))
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'New query', exact: true }).first().click()
  await panel().locator('.cm-content').fill("SELECT 1 AS id, '=1+1' AS name")
  await panel().getByRole('button', { name: 'Run', exact: true }).click()
  await panel().getByRole('gridcell', { name: '=1+1' }).waitFor()
  await panel().getByRole('button', { name: 'Export' }).click()
  await panel().getByRole('menuitem', { name: 'Google Sheets…' }).click()
  const s = dialog('Send to Google Sheets')
  await s.getByRole('button', { name: 'Send rows' }).click()
  await s.getByText('Paste the address of a spreadsheet.').waitFor()
  await s.getByLabel('Address of the spreadsheet').fill(LINK)
  await s.getByLabel('Name of the tab').fill('pens')
  await s.getByLabel('Key file of a service account').fill(join(folder, 'key.json'))
  await shot('dialog')
  await s.getByRole('button', { name: 'Send rows' }).click()
  await page.getByText('Sent 1 row to Google Sheets').waitFor()
  await shot('sent')
  expect(server.shown('pens')).toEqual([['id', 'name'], [1, '=1+1']])
  await page.getByRole('button', { name: 'Open', exact: true }).last().click()
  await expect.poll(() => app.evaluate(() => (globalThis as { opened?: string }).opened)).toMatch(new RegExp(`${BOOK}/edit#gid=\\d+$`))
})

it('fills a tab again on a schedule', async () => {
  await panel().getByRole('button', { name: /schedule/i }).click()
  const d = dialog('Run on a schedule')
  await d.getByLabel('Name', { exact: true }).fill('Pens')
  await d.getByRole('button', { name: 'Google Sheets…' }).click()
  // The spreadsheet of last time is filled in.
  expect(await d.getByLabel('Address of the spreadsheet').inputValue()).toBe(LINK)
  await shot('schedule')
  await d.getByRole('button', { name: 'Save schedule' }).click()
  await d.waitFor({ state: 'detached' })
  server.state.tabs.find((t) => t.title === 'pens')!.cells = [[{ userEnteredValue: { stringValue: 'old' } }]]
  await page.getByRole('button', { name: 'Schedules' }).click()
  await dialog('Schedules').getByRole('button', { name: 'Run Pens now' }).click()
  await dialog('Schedules').getByRole('button', { name: 'Open the sheet of Pens' }).waitFor()
  await shot('schedules')
  expect(server.shown('pens')).toEqual([['id', 'name'], [1, '=1+1']])
  expect(problems).toEqual([])
})
