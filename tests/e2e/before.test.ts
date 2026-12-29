import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-before-e2e-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--password-store=basic'], env: { ...process.env, DB_CLIENT_USER_DATA: folder } as Record<string, string> })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
})
afterAll(async () => {
  await app.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('connects with the password that a command writes, and does not ask or keep it', async () => {
  await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
  const d = page.getByRole('dialog', { name: 'New connection' })
  await d.getByRole('radio', { name: 'MySQL, MariaDB' }).click()
  await d.getByLabel(/^Port/).first().fill('33061')
  await d.getByLabel(/^User/).first().fill('root')
  await d.getByText('Command before connecting', { exact: true }).click()
  await d.getByLabel('Runs on this computer, in your shell').fill('echo no | grep yes')
  await d.getByRole('button', { name: 'Test' }).click()
  await d.getByText('The command before connecting failed.').waitFor()
  await d.getByLabel('Runs on this computer, in your shell').fill('echo test$(printf p)w')
  expect(await d.locator('input[type=password]').first().getAttribute('placeholder')).toBe('From the command before connecting')
  if (process.env['SHOTS']) await page.screenshot({ path: join(process.env['SHOTS'], 'before.png') })
  await d.getByRole('button', { name: 'Save and connect' }).click()
  await page.getByRole('button', { name: 'New query' }).waitFor()
  if (process.env['SHOTS']) await page.screenshot({ path: join(process.env['SHOTS'], 'before2.png') })
  expect(await readFile(join(folder, 'connections.json'), 'utf8')).toContain('"use": "password"')
})
