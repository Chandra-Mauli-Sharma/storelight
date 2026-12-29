import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { mainWindow } from './window'

let app: ElectronApplication
let page: Page
let folder: string
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'db-client-vim-e2e-'))
  app = await _electron.launch({ args: ['.', ...(process.platform === 'linux' ? ['--no-sandbox'] : []), '--password-store=basic'], env: { ...process.env, DB_CLIENT_USER_DATA: folder } as Record<string, string> })
  page = await mainWindow(app)
  page.setDefaultTimeout(8000)
})
afterAll(async () => {
  await app.close().catch(() => {})
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

it('uses the keys of Vim in the editor once they are turned on', async () => {
  await page.getByRole('main').getByRole('button', { name: 'Try sample data' }).click()
  const editor = page.getByRole('textbox', { name: 'SQL editor' })
  await editor.waitFor()
  await page.getByRole('button', { name: 'New query' }).click()
  await expect.poll(() => editor.innerText()).toMatch(/^\s*$|Write SQL/)
  await editor.click()
  await page.keyboard.type('SELECT 1 AS one')

  // An editor that is open changes too.
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByLabel('Use the keys of Vim in the editor').check()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await editor.click()
  await page.keyboard.press('Escape')
  await page.keyboard.type('yyp')
  await page.keyboard.type('0cwDELETE')
  await page.getByText('--INSERT--').waitFor()
  await page.keyboard.press('Escape')
  expect(await editor.innerText()).toBe('SELECT 1 AS one\nDELETE 1 AS one')
  if (process.env['SHOTS']) await page.screenshot({ path: join(process.env['SHOTS'], 'vim.png') })
  await page.keyboard.type('dd"+yy')
  await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('SELECT 1 AS one\n')
  await page.keyboard.type('u')
  await expect.poll(() => editor.innerText()).toBe('SELECT 1 AS one\nDELETE 1 AS one')
  await page.keyboard.type('Gdd')
  await app.evaluate(({ clipboard }) => clipboard.writeText('-- pasted\n'))
  await page.keyboard.type('"+p')
  await expect.poll(() => editor.innerText()).toBe('SELECT 1 AS one\n-- pasted')
  await page.keyboard.type(':run\n')
  await page.getByRole('columnheader', { name: /one/ }).waitFor()
})
