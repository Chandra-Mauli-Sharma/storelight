import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile } from '../../src/shared/types'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
let app: ElectronApplication
let page: Page
let folder: string
const problems: string[] = []
const shot = async (name: string): Promise<void> => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS, `replication-${name}.png`) }) } }
const profile = (name: string, port: number): ConnectionProfile => ({
  id: name, name, engine: 'postgres', host: '127.0.0.1', port, user: 'postgres', database: 'postgres', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 4000, statementTimeoutMs: 0,
})
const shop = profile('Shop', 54321)
const reports = profile('Reports', 54322)
const servers = [shop, reports].map((p) => new Workspace(p, { password: 'testpw' }))
const sql = async (ws: Workspace, text: string, database = 'e2e_sent'): Promise<void> => {
  const failed = (await ws.run('t', text, { database, maxRows: 10, manualCommit: false })).outcomes.find((o) => o.error)
  if (failed) throw new Error(failed.error!.message)
}
const clear = async (): Promise<void> => {
  for (const s of ['ALTER SUBSCRIPTION reports DISABLE', 'ALTER SUBSCRIPTION reports SET (slot_name = NONE)', 'DROP SUBSCRIPTION reports']) await sql(servers[1]!, s).catch(() => {})
  await sql(servers[0]!, "SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE database = 'e2e_sent' AND active", 'postgres')
  await sql(servers[0]!, "SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE database = 'e2e_sent'", 'postgres')
  for (const ws of servers) await sql(ws, 'DROP DATABASE IF EXISTS e2e_sent WITH (FORCE)', 'postgres')
}

beforeAll(async () => {
  await clear()
  for (const ws of servers) {
    await sql(ws, 'CREATE DATABASE e2e_sent', 'postgres')
    await sql(ws, 'CREATE TABLE orders (id int PRIMARY KEY, total int); CREATE TABLE visits (page text)')
  }
  await sql(servers[0]!, 'INSERT INTO orders VALUES (1, 50), (2, 500)')
  folder = await mkdtemp(join(tmpdir(), 'db-client-replication-'))
  await mkdir(join(folder, 'data'))
  await writeFile(join(folder, 'data/connections.json'), JSON.stringify([shop, reports].map((p) => ({ profile: p, updatedAt: 1 }))))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data'), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}, 60_000)
afterAll(async () => {
  await app?.close().catch(() => {})
  await clear()
  for (const ws of servers) await ws.close()
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

const open = async (name: string) => {
  await page.getByRole('treeitem', { name, exact: true }).click()
  const password = page.getByRole('dialog').getByLabel(/Password/).first()
  await password.fill('testpw')
  await page.getByLabel('Save in the keychain').uncheck()
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.getByRole('treeitem', { name: 'e2e_sent', exact: true }).last().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Publications and subscriptions…' }).click()
  const d = page.getByRole('dialog', { name: 'Publications and subscriptions of e2e_sent' })
  await d.getByRole('heading', { name: 'Kept for others' }).waitFor()
  return d
}

it('publishes a table and subscribes to it on another server', async () => {
  const d = await open('Shop')
  await shot('empty')
  await d.getByRole('button', { name: 'New publication…' }).click()
  await d.getByLabel('Name').fill('changes')
  await d.getByLabel('public.orders').check()
  await d.getByLabel('Only rows of orders where').fill('id > 1')
  await shot('publication')
  await d.getByRole('button', { name: 'Review and create' }).click()
  const sure = page.getByRole('dialog', { name: 'Create this publication?' })
  await sure.getByText('CREATE PUBLICATION').waitFor()
  await shot('publication-sql')
  await sure.getByRole('button', { name: 'Create' }).click()
  await d.getByText('public.orders where id > 1').waitFor()
  await d.getByRole('button', { name: 'Edit' }).click()
  await d.getByLabel('public.visits').check()
  await d.getByRole('button', { name: 'Review changes' }).click()
  await page.getByRole('dialog', { name: 'Change changes?' }).getByRole('button', { name: 'Save changes' }).click()
  await d.getByText(/Without a primary key.*public\.visits/).waitFor()
  await d.getByRole('button', { name: 'Close' }).last().click()
  await page.getByRole('treeitem', { name: 'Shop', exact: true }).press('ArrowLeft')

  const r = await open('Reports')
  await r.getByRole('button', { name: 'New subscription…' }).click()
  await r.getByLabel('Name', { exact: true }).fill('reports')
  await r.getByLabel('Fill in from a connection').selectOption('Shop')
  expect(await r.getByLabel('User').inputValue()).toBe('postgres')
  await r.getByLabel('Host, as this server reaches it').fill('postgres')
  await r.getByLabel('Port').fill('5432')
  await r.getByLabel('Database').fill('e2e_sent')
  await r.getByLabel('Password').fill('testpw')
  await r.getByLabel('Publications there').fill('changes')
  await shot('subscription')
  await r.getByRole('button', { name: 'Review and create' }).click()
  const make = page.getByRole('dialog', { name: 'Create this subscription?' })
  expect(await make.locator('code').innerText()).not.toContain('testpw')
  await shot('subscription-sql')
  await make.getByRole('button', { name: 'Create' }).click()
  await r.getByText('changes from').waitFor()
  await expect.poll(async () => { await r.getByRole('button', { name: 'Refresh' }).click(); return r.getByText('Running').count() }, { timeout: 10_000 }).toBe(1)
  await expect.poll(async () => { await r.getByRole('button', { name: 'Refresh' }).click(); return r.getByText(/2 tables up to date/).count() }, { timeout: 10_000 }).toBe(1)
  expect(await r.innerText()).not.toContain('testpw')
  await shot('running')
  await r.getByRole('button', { name: 'Remove', exact: true }).click()
  await page.getByRole('dialog', { name: 'Remove reports?' }).getByRole('button', { name: 'Remove' }).click()
  await page.getByText('Subscription removed').waitFor()
  expect(problems).toEqual([])
}, 60_000)
