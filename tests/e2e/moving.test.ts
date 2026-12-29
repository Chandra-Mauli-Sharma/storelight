import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const shot = async (name: string): Promise<void> => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `moving-${name}.png`) }) }
const start = async (data: string): Promise<void> => {
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, data), DB_CLIENT_CHECK_UPDATES: '1' } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
}
const command = (name: string) => app.evaluate(({ BrowserWindow }, c) => { BrowserWindow.getAllWindows()[0]!.webContents.send('menu', c) }, name)
const base = { host: '', port: 1, user: '', database: '', environment: 'development', readOnly: false, tls: { mode: 'disable' }, ssh: { enabled: false, port: 22, auth: 'key' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0 }

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-moving-'))
  await copyFile(join(import.meta.dirname, '../../npm/check.duckdb'), join(folder, 'pets.duckdb'))
  const { mkdir } = await import('node:fs/promises')
  await mkdir(join(folder, 'old'))
  await writeFile(join(folder, 'old/connections.json'), JSON.stringify([
    { profile: { ...base, id: 'c1', name: 'Pets', engine: 'duckdb', file: join(folder, 'pets.duckdb') }, secrets: {} },
    { profile: { ...base, id: 'c2', name: 'Orders', engine: 'postgres', host: 'db.internal', port: 5432, user: 'asha', database: 'shop', before: { command: 'get-password orders', use: 'password' } }, secrets: {} },
  ]))
  await writeFile(join(folder, 'old/queries.json'), JSON.stringify([{ id: 'q1', name: 'Pets by kind', sql: 'SELECT kind, count(*) FROM pets GROUP BY kind', connectionId: 'c1', database: '' }]))
  await writeFile(join(folder, 'old/schedules.json'), JSON.stringify([{ id: 's1', name: 'Count pets', connectionId: 'c1', database: '', sql: 'SELECT count(*) FROM pets', repeat: { time: '09:00', days: [1] }, tell: 'rows', save: null, on: true, since: 1 }]))
  await writeFile(join(folder, 'old/settings.json'), JSON.stringify({ color: 'violet' }))
})
afterAll(async () => {
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('saves everything in one file with a password', async () => {
  await start('old')
  await app.evaluate(({ dialog: d }, path) => { d.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: path })) as never }, join(folder, 'all.storelight'))
  await command('move-out')
  const d = page.getByRole('dialog', { name: 'Take everything to another computer' })
  await d.getByText('Connections 2').waitFor()
  await d.getByText('Saved queries 1').waitFor()
  await d.getByLabel(/^Password for the file/).fill('correct horse')
  await d.getByLabel('The same again').fill('correct hors')
  expect(await d.getByRole('button', { name: 'Save the file' }).isDisabled()).toBe(true)
  await d.getByLabel('The same again').fill('correct horse')
  await shot('out')
  await d.getByRole('button', { name: 'Save the file' }).click()
  await page.getByText(/^Saved all\.storelight/).waitFor()
  const bytes = await readFile(join(folder, 'all.storelight'))
  expect(bytes.subarray(0, 17).toString()).toBe('STORELIGHT MOVE 1')
  expect(bytes.includes('Pets')).toBe(false)
  await app.close()
})

it('adds it on another computer', async () => {
  await start('new')
  await app.evaluate(({ dialog: d }, path) => { d.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [path] })) as never }, join(folder, 'all.storelight'))
  await command('move-in')
  const d = page.getByRole('dialog', { name: 'Bring in from another computer' })
  await d.getByRole('button', { name: 'Choose the file' }).click()
  await d.getByLabel('The password of the file').fill('something else')
  await d.getByRole('button', { name: 'Open', exact: true }).click()
  await d.getByText('The password is wrong, or the file is damaged.').waitFor()
  await d.getByLabel('The password of the file').fill('correct horse')
  await d.getByRole('button', { name: 'Open', exact: true }).click()
  await d.getByText('Runs a command before it connects: get-password orders').waitFor()
  await d.getByText('They arrive turned off').waitFor()
  await shot('in')
  await d.getByRole('button', { name: 'Add these' }).click()
  await page.getByText('Added. Connections: 2, everything else: 2.').waitFor()
  await page.getByRole('treeitem', { name: 'Orders', exact: true }).waitFor()
  await expect.poll(async () => JSON.parse(await readFile(join(folder, 'new/settings.json'), 'utf8')).color).toBe('violet')
  const [s] = JSON.parse(await readFile(join(folder, 'new/schedules.json'), 'utf8'))
  expect([s.name, s.on]).toEqual(['Count pets', false])
  await page.getByRole('treeitem', { name: 'Pets', exact: true }).click()
  await page.getByRole('treeitem', { name: /^pets/ }).first().waitFor()
})

it('finds nothing to add the second time', async () => {
  await command('move-in')
  const d = page.getByRole('dialog', { name: 'Bring in from another computer' })
  await d.getByRole('button', { name: 'Choose the file' }).click()
  await d.getByLabel('The password of the file').fill('correct horse')
  await d.getByRole('button', { name: 'Open', exact: true }).click()
  await d.getByText('Already here').first().waitFor()
  await shot('again')
  expect(await d.getByRole('button', { name: 'Add these' }).isDisabled()).toBe(true)
  await d.getByRole('button', { name: 'Cancel' }).click()
  expect(problems).toEqual([])
})
