import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const INSTANCE = `app-${process.pid}`
const HOST = 'http://127.0.0.1:19020/v1'
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const panel = () => page.locator('.tab-panel[data-active]')
const post = async (path: string, body: object): Promise<void> => {
  const answer = await fetch(`${HOST}/${path}`, { method: 'POST', body: JSON.stringify(body) })
  if (!answer.ok) throw new Error(await answer.text())
}
const shot = async (name: string): Promise<void> => { if (process.env['SHOTS']) await page.screenshot({ path: `${process.env['SHOTS']}/spanner-${name}.png` }) }

beforeAll(async () => {
  await post('projects/demo/instances', { instanceId: INSTANCE, instance: { config: 'projects/demo/instanceConfigs/emulator-config', displayName: 'Test', nodeCount: 1 } })
  await post(`projects/demo/instances/${INSTANCE}/databases`, { createStatement: 'CREATE DATABASE shop', extraStatements: ['CREATE TABLE pens (id INT64 NOT NULL, name STRING(100), tags ARRAY<STRING(20)>) PRIMARY KEY (id)'] })
  folder = await mkdtemp(join(tmpdir(), 'db-client-spanner-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  app?.process().kill()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('connects with an address, adds a row and queries it', async () => {
  await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByRole('radio', { name: 'Spanner' }).click()
  await shot('empty')
  await d.getByLabel('Paste a connection URL to fill in the form').fill(`jdbc:cloudspanner://localhost:9010/projects/demo/instances/${INSTANCE}/databases/shop?usePlainText=true`)
  await page.keyboard.press('Enter')
  await expect.poll(() => d.getByLabel('Instance ID').inputValue()).toBe(INSTANCE)
  await d.getByText('Another server, for testing').click().catch(() => {})
  if (!(await d.getByLabel('Port', { exact: true }).isVisible())) await d.getByText('Another server, for testing').click()
  await d.getByLabel('Port', { exact: true }).fill('19020')
  await shot('form')
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await d.waitFor({ state: 'detached' })
  await page.getByRole('treeitem', { name: /^pens/ }).last().click()
  await panel().getByRole('button', { name: 'Add row' }).click()
  await page.keyboard.press('Escape')
  await shot('table')
  await page.getByRole('button', { name: 'New query' }).click()
  await panel().locator('.cm-content').fill(`INSERT INTO pens (id, name, tags) VALUES (1, 'red', ['a', 'b']);\nSELECT * FROM pens`)
  await panel().getByRole('button', { name: 'Run all' }).click()
  const sure = page.getByRole('dialog', { name: 'Run this statement?' })
  if (await sure.waitFor({ timeout: 1500 }).then(() => true, () => false)) await sure.getByRole('button', { name: /^Run/ }).click()
  await panel().getByRole('gridcell', { name: 'red' }).waitFor()
  await shot('query')
  expect(await panel().getByRole('gridcell', { name: '["a", "b"]' }).count()).toBe(1)
  expect(problems).toEqual([])
})
