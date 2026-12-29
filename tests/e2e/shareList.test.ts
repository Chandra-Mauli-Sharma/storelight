import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

const SHOTS = process.env['SHOTS']
const COUNT = 9
let app: ElectronApplication
let page: Page
let folder: string

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-share-list-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: join(folder, 'data') } })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
  for (let n = 1; n <= COUNT; n++) {
    const saved = await page.evaluate((profile) => (window as unknown as { bridge: { request(name: string, args: unknown[]): Promise<{ ok: boolean }> } }).bridge.request('saveProfile', [profile, {}, []]), {
      id: `shop-${n}`, name: `Shop ${n}`, engine: 'sqlite', file: join(folder, `${n}.sqlite`), host: '', port: 1, user: '', database: '', environment: 'production', readOnly: false, tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0,
    })
    expect(saved.ok).toBe(true)
  }
  await page.reload()
})
afterAll(async () => {
  await app?.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('shows every connection on the MCP page, with none cut off inside the list', async () => {
  await page.getByRole('button', { name: 'MCP', exact: true }).click()
  await page.getByRole('button', { name: 'Turn on MCP' }).click()
  const list = page.locator('.share-list')
  await list.waitFor()
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'share-list.png') })
  expect(await list.getByRole('combobox').count()).toBe(COUNT)
  // macOS hides the scroll bar, so a list that scrolls by itself looks as if it ended there.
  expect(await list.evaluate((e) => e.scrollHeight - e.clientHeight)).toBe(0)
  // The page itself scrolls, so the last one can still be reached and shared.
  await page.getByLabel(`Access to Shop ${COUNT}`).selectOption('read')
  await page.getByRole('button', { name: `Keep parts of Shop ${COUNT} private` }).waitFor()
})
