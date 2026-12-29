import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startServer } from '../../src/server/index'
import { CLIENT, pretendCompany, SECRET, type Pretend } from '../company'

const SHOTS = process.env['SHOTS']
let browser: Browser
let company: Pretend
const problems: string[] = []
const shot = async (page: Page, name: string): Promise<void> => { if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS, `company-${name}.png`) }) } }
const visit = async (address: string): Promise<Page> => {
  const page = await (await browser.newContext({ viewport: { width: 1100, height: 720 } })).newPage()
  page.setDefaultTimeout(8000)
  page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()) })
  page.on('pageerror', (e) => problems.push(e.message))
  await page.goto(address)
  return page
}
const team = async (only: boolean) => {
  const folder = await mkdtemp(join(tmpdir(), 'storelight-company-page-'))
  let told = ''
  const running = await startServer({ folder, host: '127.0.0.1', port: 0, url: '', key: '', pages: resolve('out/team'), version: '9.9.9', company: { issuer: company.issuer, client: CLIENT, secret: SECRET, name: 'Google', only }, tell: (t) => { told += `${t}\n` } })
  return { at: `http://127.0.0.1:${running.port}`, link: () => /http\S+#invite=[\w-]+/.exec(told)![0], stop: async () => { await running.stop(); await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } }
}

beforeAll(async () => {
  company = await pretendCompany()
  browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium' } : { channel: 'chrome' })
})
afterAll(async () => { await browser?.close(); await company?.close() })

it('signs in with the account of a company, once someone is invited', async () => {
  const t = await team(true)
  try {
    const admin = await visit(t.link())
    // The first administrator chooses a password, whatever the others use.
    await admin.getByLabel('Password').fill('a long password')
    await admin.getByRole('button', { name: 'Save and go in' }).click()
    await admin.getByRole('heading', { name: 'No connections yet' }).waitFor()

    company.who = { sub: '1', email: 'asha@acme.in', name: 'Asha' }
    const asha = await visit(`${t.at}/#form=abc`)
    await asha.getByRole('link', { name: 'Sign in with Google' }).waitFor()
    expect(await asha.getByLabel('Password').count()).toBe(0)
    await shot(asha, 'only')
    await asha.getByRole('link', { name: 'Sign in with Google' }).click()
    await asha.getByRole('alert').getByText('You are not in this team yet').waitFor()
    await shot(asha, 'unknown')

    await admin.getByRole('main').getByRole('button', { name: /^Invite someone/ }).click()
    const d = admin.getByRole('dialog', { name: 'Invite someone' })
    await d.getByLabel('Name').fill('Asha')
    await d.getByLabel('Email address, to sign in with').fill('asha@acme.in')
    await shot(admin, 'invite')
    await d.getByRole('button', { name: 'Invite', exact: true }).click()
    await admin.getByRole('dialog', { name: 'Asha can sign in' }).getByText(t.at).waitFor()
    await shot(admin, 'invited')

    await asha.getByRole('link', { name: 'Sign in with Google' }).click()
    await asha.locator('.sidebar, aside, nav').first().waitFor()
    await asha.waitForTimeout(500)
    await shot(asha, 'in')
    expect(await asha.evaluate(() => fetch('/api/me').then((r) => r.json()))).toMatchObject({ me: { name: 'Asha', state: 'active' } })
  } finally { await t.stop() }
})

it('offers both ways when passwords are fine too', async () => {
  const t = await team(false)
  try {
    const page = await visit(t.at)
    await page.getByRole('link', { name: 'Sign in with Google' }).waitFor()
    await page.getByLabel('Password').waitFor()
    await shot(page, 'both')
  } finally { await t.stop() }
  expect(problems.filter((p) => !/Failed to (?:load|fetch)|ERR_/.test(p))).toEqual([])
})
