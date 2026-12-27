import { mkdtemp, rm } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `influx-${name}.png`) }) }
const panel = () => page.locator('.tab-panel:not([hidden])')
const dialog = (name: string | RegExp) => page.getByRole('dialog', { name })

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-influx-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
})
afterAll(async () => {
  await app?.evaluate(({ dialog: d }) => { d.showMessageBoxSync = () => 1 }).catch(() => {})
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true })
})
afterEach(async ({ task }) => { if (task.result?.state === 'fail') await shot(`failed-${task.name.slice(0, 20)}`) })

const write = async (sql: string): Promise<void> => {
  const editor = panel().locator('.cm-content')
  await editor.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await editor.fill(sql)
}
const run = () => panel().getByRole('button', { name: 'Run', exact: true }).click()


it('connects and shows the newest points first', async () => {
  await fetch('http://127.0.0.1:18086/write?db=shop', { method: 'POST', headers: { authorization: `Basic ${Buffer.from('root:testpw').toString('base64')}` }, body: Array.from({ length: 60 }, (_, i) => `e2e_temp,room=${i % 2 ? 'hall' : 'kitchen'} value=${18 + (i % 7)},open=${i % 3 === 0} ${BigInt(Date.now() - (60 - i) * 60_000) * 1_000_000n}`).join('\n') })
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = dialog('New connection')
  await d.getByRole('radio', { name: 'InfluxDB' }).click()
  expect(await d.getByLabel('Port', { exact: true }).inputValue()).toBe('8086')
  await d.getByLabel('Name', { exact: true }).fill('Sensors')
  await d.getByLabel('Port', { exact: true }).fill('18086')
  await d.getByLabel('Token', { exact: true }).waitFor()
  await d.getByLabel('User', { exact: true }).fill('root')
  await d.getByLabel('Password', { exact: true }).fill('testpw')
  await d.getByLabel('Database or bucket', { exact: true }).fill('shop')
  await d.getByRole('checkbox', { name: /Save password/ }).uncheck()
  await shot('form')
  await d.getByRole('button', { name: 'Test', exact: true }).click()
  await d.getByText(/Connected to InfluxDB 1/).waitFor()
  await d.getByRole('button', { name: 'Save and connect' }).click()
  const asked = dialog('Connect to Sensors')
  await asked.getByLabel(/^Password for/).fill('testpw')
  await asked.getByLabel('Save in the keychain').uncheck()
  await asked.getByRole('button', { name: 'Connect' }).click()
  await page.getByRole('treeitem', { name: /^e2e_temp/ }).click()
  await panel().getByRole('gridcell', { name: 'kitchen', exact: true }).first().waitFor()
  await shot('table')
  await panel().getByRole('tab', { name: 'Structure' }).click()
  await panel().getByText(/A point is known by its time/).waitFor()
  await shot('structure')
})

it('runs InfluxQL and draws it', async () => {
  await page.getByRole('button', { name: 'New query' }).click()
  await write('SELECT mean(value) FROM e2e_temp WHERE time > now() - 2h GROUP BY time(10m), room fill(none)')
  await run()
  await panel().getByRole('columnheader', { name: /mean/ }).waitFor()
  await shot('query')
  await panel().getByRole('button', { name: 'Chart' }).click()
  await panel().getByRole('img').first().waitFor()
  await shot('chart')
})

it('writes and drops', async () => {
  await write('INSERT e2e_temp,room=attic value=30')
  await run()
  await panel().getByText(/1 row|1 point/).first().waitFor()
  await write('DROP MEASUREMENT e2e_temp')
  await run()
  await dialog(/./).getByRole('button', { name: /Run|Drop/ }).click()
  await panel().getByText(/Done|OK|no rows|finished|0 rows/i).first().waitFor()
  await shot('dropped')
  expect(problems).toEqual([])
})
