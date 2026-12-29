import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { D1_TOKEN, startD1 } from '../d1Server'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
let server: Awaited<ReturnType<typeof startD1>>
const panel = () => page.locator('.tab-panel[data-active]')
const dialog = () => page.getByRole('dialog', { name: 'New connection' })

beforeAll(async () => {
  server = await startD1()
  folder = await mkdtemp(join(tmpdir(), 'db-client-web-sqlite-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
})
afterAll(async () => {
  // A failed test can leave a change that is not saved, and closing asks about it.
  app?.process().kill()
  await server?.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('connects to Cloudflare D1, and asks for a token when it is wrong', async () => {
  await page.getByRole('button', { name: 'New connection' }).first().click()
  await dialog().getByRole('radio', { name: 'SQLite' }).click()
  await dialog().getByLabel('Where it is').selectOption({ label: 'Cloudflare D1' })
  await dialog().getByLabel('Account ID').fill('https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/workers/d1/databases/11111111-2222-3333-4444-555555555555')
  expect(await dialog().getByLabel('Account ID').inputValue()).toBe('0123456789abcdef0123456789abcdef')
  expect(await dialog().getByLabel('Database ID').inputValue()).toBe('11111111-2222-3333-4444-555555555555')
  // The server of this test stands in for Cloudflare's.
  await dialog().getByLabel('Paste a connection URL to fill in the form').fill(server.file)
  await page.keyboard.press('Enter')
  await dialog().getByText('Filled in Cloudflare D1. Enter its token below.').waitFor()
  await dialog().getByLabel('Name', { exact: true }).fill('Shop on D1')
  await dialog().getByLabel('API token').fill('wrong')
  await dialog().getByRole('button', { name: 'Test' }).click()
  await dialog().getByText(/^Cloudflare D1 did not accept this token\. It needs the permission D1 Edit/).waitFor()
  await dialog().getByLabel('API token').fill(D1_TOKEN)
  await dialog().getByRole('button', { name: 'Test' }).click()
  await dialog().getByText(/^Connected to Cloudflare D1\./).waitFor()
  await page.screenshot({ path: '/tmp/s177/d1-form.png' }).catch(() => {})
  // This computer may have no keychain.
  await dialog().getByLabel(/^Save token/).uncheck()
  await dialog().getByRole('button', { name: 'Save and connect' }).click()
  await dialog().waitFor({ state: 'detached' })
  expect(await readFile(join(folder, 'connections.json'), 'utf8')).not.toContain(D1_TOKEN)
})

it('makes a table there, edits its rows and saves them together', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().getByRole('textbox', { name: 'SQL editor' }).click()
  await page.keyboard.insertText("CREATE TABLE pens (id INTEGER PRIMARY KEY, name TEXT NOT NULL); INSERT INTO pens VALUES (1, 'red'), (2, 'blue');")
  await panel().getByRole('button', { name: 'Run all' }).click()
  await page.getByRole('treeitem', { name: /^pens/ }).click()
  const cell = panel().getByRole('gridcell', { name: 'red', exact: true })
  await cell.dblclick()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type('green')
  await page.keyboard.press('Enter')
  await panel().getByRole('button', { name: /^Review/ }).click()
  await page.getByRole('dialog').getByRole('button', { name: /^Save/ }).click()
  await expect.poll(() => server.asked.some((sql) => /^UPDATE .*'green'/s.test(sql)), { timeout: 8000 }).toBe(true)
  await panel().getByRole('gridcell', { name: 'green', exact: true }).waitFor()
  expect(server.asked.at(-1)).not.toMatch(/^(?:BEGIN|COMMIT)/)
  await page.screenshot({ path: '/tmp/s177/d1-table.png' }).catch(() => {})
})
