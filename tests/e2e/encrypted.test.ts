import { cp, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
let file: string

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-encrypted-'))
  file = join(folder, 'pets.db')
  await cp(join(import.meta.dirname, '../fixtures/sqlcipher4.db'), file)
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data') } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
})
afterAll(async () => {
  app?.process().kill()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})
const form = async () => {
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByRole('radio', { name: 'SQLite', exact: true }).click()
  await d.getByLabel('Database file').fill(file)
  return d
}

it('says when the password does not fit, and asks for it when none was given', async () => {
  const d = await form()
  await d.getByLabel(/^Password/).first().fill('red')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText('The password does not fit this file.').waitFor()
  await d.getByLabel(/^Password/).first().fill('')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const asks = page.getByRole('dialog', { name: 'Connect to pets.db' })
  await asks.getByLabel('Password for pets.db').fill("it's blue")
  if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/asks.png` })
  await asks.getByLabel(/^Save/).uncheck()
  await asks.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^pets(?!\.)/ }).last().click()
  await page.getByRole('gridcell', { name: 'Rex' }).waitFor()
  expect(await page.getByRole('gridcell', { name: '9007199254740993' }).count()).toBe(1)
})
it('opens with the password that was typed into the form', async () => {
  const d = await form()
  await d.getByLabel('Name', { exact: true }).fill('Again')
  await d.getByLabel(/^Password/).first().fill("it's blue")
  if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/form.png` })
  // There is no keychain to test with.
  await d.getByLabel(/^Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByRole('treeitem', { name: 'Again' }).waitFor()
  await expect.poll(() => page.getByRole('treeitem', { name: /^pets(?!\.)/ }).count()).toBe(2)
})
