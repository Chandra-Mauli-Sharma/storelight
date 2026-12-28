import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { ATHENA_KEYS, FakeAthena } from '../athenaServer'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
const server = new FakeAthena()
const panel = () => page.locator('.tab-panel[data-active]')
const dialog = () => page.getByRole('dialog', { name: 'New connection' })

beforeAll(async () => {
  await server.start()
  folder = await mkdtemp(join(tmpdir(), 'db-client-athena-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
})
afterAll(async () => {
  app?.process().kill()
  await server.stop()
  await rm(folder, { recursive: true, force: true })
})

it('asks for a token of MotherDuck', async () => {
  await page.getByRole('button', { name: 'New connection' }).first().click()
  await dialog().getByRole('radio', { name: 'DuckDB' }).click()
  await dialog().getByLabel('Where it is').selectOption({ label: 'MotherDuck' })
  await dialog().getByLabel('Database', { exact: true }).fill('my_db')
  await dialog().getByRole('button', { name: 'Test' }).click()
  await dialog().getByText('Enter an access token of MotherDuck.').waitFor()
  await page.screenshot({ path: '/tmp/s178/motherduck.png' }).catch(() => {})
})

it('connects to Amazon Athena and opens a table', async () => {
  await dialog().getByRole('radio', { name: 'Trino' }).click()
  await dialog().getByLabel('Where it is').selectOption({ label: 'Amazon Athena' })
  await dialog().getByLabel('Region').fill('ap-south-1')
  await dialog().getByLabel('Access key ID').fill(ATHENA_KEYS.id)
  await dialog().getByText('Another server, for testing').click()
  expect(await dialog().getByLabel('Host', { exact: true }).inputValue()).toBe('athena.ap-south-1.amazonaws.com')
  await page.screenshot({ path: '/tmp/s178/athena.png' }).catch(() => {})
  await dialog().getByLabel('Host', { exact: true }).fill('127.0.0.1')
  await dialog().getByLabel('Port', { exact: true }).fill(String(server.port))
  await dialog().locator('summary').filter({ hasText: 'Encryption' }).click()
  await dialog().getByLabel('Encryption (TLS)').selectOption('disable')
  await dialog().getByLabel('Name', { exact: true }).fill('Lake')
  await dialog().getByLabel('Secret access key').fill(ATHENA_KEYS.secret)
  await dialog().getByRole('button', { name: 'Test' }).click()
  await dialog().getByText(/^Connected to Amazon Athena\./).waitFor()
  // This computer may have no keychain.
  await dialog().getByLabel(/^Save secret key/).uncheck()
  await dialog().getByRole('button', { name: 'Save and connect' }).click()
  await dialog().waitFor({ state: 'detached' })
  expect(await readFile(join(folder, 'connections.json'), 'utf8')).not.toContain(ATHENA_KEYS.secret)
  await page.getByRole('treeitem', { name: 'shop' }).click()
  await page.getByRole('treeitem', { name: 'orders' }).click()
  await panel().getByText('c1', { exact: true }).waitFor()
  await page.screenshot({ path: '/tmp/s178/orders.png' }).catch(() => {})
})

it('offers only what Athena can do', async () => {
  await page.getByRole('treeitem', { name: 'orders' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Drop…' }).waitFor()
  expect(await page.getByRole('menuitem', { name: 'Rename…' }).count()).toBe(0)
  expect(await page.getByRole('menuitem', { name: 'Empty…' }).count()).toBe(0)
  await page.keyboard.press('Escape')
  await page.getByRole('treeitem', { name: 'shop' }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'New table from files in S3…' }).click()
  await panel().getByText('CREATE EXTERNAL TABLE').waitFor()
})
