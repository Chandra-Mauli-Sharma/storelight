import { createSocket } from 'node:dgram'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const browser = createSocket('udp4')
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `mssql-${name}.png`) }) }
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-mssql-'))
  // What the SQL Server Browser service of a Windows server answers.
  browser.on('message', (_m, from) => {
    const text = Buffer.from('ServerName;DB1;InstanceName;SALES;IsClustered;No;Version;16.0.1000.6;tcp;14331;;')
    browser.send(Buffer.concat([Buffer.from([5, text.length & 255, text.length >> 8]), text]), from.port, from.address)
  })
  await new Promise<void>((r) => browser.bind(1434, '127.0.0.1', r))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  browser.close()
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

it('offers every way to sign in, and connects to a named instance', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'SQL Server' }).click()
  const way = d.getByLabel(/^Sign in with/)
  await way.selectOption('windows')
  await d.getByRole('textbox', { name: 'Windows account' }).fill('SHOP\\asha')
  await shot('windows')
  await way.selectOption('browser')
  await d.getByText('Your browser opens when you connect').waitFor()
  expect(await d.getByLabel('Password', { exact: true }).count()).toBe(0)
  await shot('browser')
  await way.selectOption('app')
  await d.getByLabel('Application (client) ID').waitFor()
  await d.getByLabel('Secret', { exact: true }).waitFor()
  await way.selectOption('cli')
  await d.getByText('az login').waitFor()
  await way.selectOption('sql')
  expect(await d.getByLabel('User', { exact: true }).inputValue()).toBe('sa')
  await d.getByLabel('Host', { exact: true }).fill('127.0.0.1\\SALES')
  expect(await d.getByLabel('Port', { exact: true }).isDisabled()).toBe(true)
  await d.getByLabel('Name', { exact: true }).fill('Sales')
  await d.getByLabel('Password', { exact: true }).fill('Test-pw-1')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to .*SQL Server/).waitFor()
  await d.getByLabel(/^Save password/).uncheck()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await dialog('Connect to Sales').getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('treeitem', { name: /^Sales/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: /^Edit/ }).click()
  expect(await dialog('Edit connection').getByLabel('Host', { exact: true }).inputValue()).toBe('127.0.0.1\\SALES')
  await shot('edit')
  await page.keyboard.press('Escape')
  await dialog('Edit connection').waitFor({ state: 'detached' })
})

it('has what Microsoft Entra needs in the app', async () => {
  await page.getByRole('button', { name: 'New connection' }).first().click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'SQL Server' }).click()
  await d.getByLabel(/^Sign in with/).selectOption('app')
  // There is no such directory, and a computer without a network gets no answer at all.
  await d.getByLabel('Directory (tenant)').fill('nobody.invalid')
  await d.getByLabel('Application (client) ID').fill('00000000-0000-0000-0000-000000000001')
  await d.getByLabel('Secret', { exact: true }).fill('test')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/^(?:Microsoft Entra did not sign you in|There is no Microsoft Entra directory)/).waitFor({ timeout: 30_000 })
  expect(await d.textContent()).not.toMatch(/constructor|undefined/)
  await shot('entra-refused')
  await page.keyboard.press('Escape')
}, 45_000)

it('has nothing to complain about', () => { expect(problems).toEqual([]) })
