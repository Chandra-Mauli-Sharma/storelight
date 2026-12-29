import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'
import { expect, it } from 'vitest'
import { mainWindow } from './window'

// Needs a real keychain. On Linux, run inside a session with an unlocked GNOME keyring and set KEYRING=1.
const linux = process.platform === 'linux'
it.skipIf(linux && !process.env['KEYRING'])('saves a password encrypted and reuses it after a restart', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'db-client-keychain-'))
  const launch = () => _electron.launch({
    args: ['.', ...(linux ? ['--no-sandbox'] : [])],
    env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, ...(linux ? { DB_CLIENT_PASSWORD_STORE: 'gnome-libsecret' } : {}) },
  })
  try {
    let app = await launch()
    let page = await mainWindow(app)
    await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
    const d = page.getByRole('dialog', { name: 'New connection' })
    await d.getByLabel(/^Host/).fill('mysql://root:testpw@127.0.0.1:33061/shop')
    await d.getByLabel('Name', { exact: true }).fill('Saved')
    await d.getByRole('button', { name: 'Save and connect' }).click()
    await page.getByRole('treeitem', { name: /^items/ }).waitFor({ timeout: 10_000 })
    await app.close()
    const stored = await readFile(join(folder, 'connections.json'), 'utf8')
    expect(JSON.parse(stored)[0].secrets.password).toMatch(/^[A-Za-z0-9+/=]{20,}$/)
    expect(stored).not.toContain('testpw')
    expect(stored).not.toContain(Buffer.from('testpw').toString('base64').slice(0, 7))

    app = await launch()
    page = await mainWindow(app)
    await page.getByRole('treeitem', { name: 'Saved', exact: true }).click()
    await page.getByRole('treeitem', { name: /^items/ }).waitFor({ timeout: 10_000 })
    await app.close()
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

it.skipIf(linux && !process.env['KEYRING'])('asks the keychain again after a person closed its prompt', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'db-client-keychain-'))
  // While this file is there, the key is refused, as when the prompt is closed.
  const refusal = join(folder, 'refused')
  const launch = () => _electron.launch({
    args: ['.', ...(linux ? ['--no-sandbox'] : [])],
    env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, DB_CLIENT_REFUSE_KEYCHAIN: refusal, ...(linux ? { DB_CLIENT_PASSWORD_STORE: 'gnome-libsecret' } : {}) },
  })
  let app = await launch()
  try {
    let page = await mainWindow(app)
    const add = async (name: string): Promise<void> => {
      await page.getByRole('main').getByRole('button', { name: 'New connection' }).click()
      const d = page.getByRole('dialog', { name: 'New connection' })
      await d.getByLabel(/^Host/).fill('mysql://root:testpw@127.0.0.1:33061/shop')
      await d.getByLabel('Name', { exact: true }).fill(name)
      await d.getByRole('button', { name: 'Save and connect' }).click()
    }
    await add('Saved')
    await page.getByRole('treeitem', { name: /^items/ }).waitFor({ timeout: 10_000 })
    await app.close()

    await writeFile(refusal, '')
    app = await launch()
    page = await mainWindow(app)
    const question = page.getByRole('dialog', { name: 'Storelight needs the keychain' })
    const again = question.getByRole('button', { name: 'Ask me again' })
    await page.getByRole('treeitem', { name: 'Saved', exact: true }).click()
    await question.waitFor({ timeout: 10_000 })
    if (process.env['SHOTS']) await page.screenshot({ path: join(process.env['SHOTS'], 'keychain-again.png') })
    // Refused once more, so the question comes back.
    await again.click()
    await question.waitFor({ state: 'hidden' })
    await question.waitFor({ timeout: 10_000 })
    // The password can be typed instead, for this time only.
    await question.getByRole('button', { name: 'Type the password' }).click()
    const typed = page.getByRole('dialog', { name: 'Connect to Saved' })
    expect(await typed.getByRole('checkbox').count()).toBe(0)
    await typed.getByLabel(/^Password/).fill('testpw')
    await typed.getByRole('button', { name: 'Connect' }).click()
    await page.getByRole('treeitem', { name: /^items/ }).waitFor({ timeout: 10_000 })
    await page.getByRole('treeitem', { name: 'Saved', exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Disconnect' }).click()

    // Another try asks again by itself, and this time it is allowed.
    await rm(refusal)
    await page.getByRole('treeitem', { name: 'Saved', exact: true }).click()
    await page.getByRole('treeitem', { name: /^items/ }).waitFor({ timeout: 10_000 })
    expect(await question.count()).toBe(0)
    await app.close()
  } finally {
    await app.close().catch(() => {})
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 90_000)

it('finds a database in Docker and opens it with one click', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'db-client-found-'))
  const app = await _electron.launch({ args: ['.', ...(linux ? ['--no-sandbox'] : [])], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder, ...(process.env['KEYRING'] ? { DB_CLIENT_PASSWORD_STORE: 'gnome-libsecret' } : {}) } })
  try {
    const page = await mainWindow(app)
    await page.getByRole('button', { name: 'Find databases' }).click()
    const d = page.getByRole('dialog', { name: 'Databases on this computer' })
    const mysql = d.getByRole('listitem', { name: 'tests mysql' })
    await mysql.waitFor({ timeout: 15_000 })
    if (process.env['SHOTS']) await page.waitForTimeout(250).then(() => page.screenshot({ path: join(process.env['SHOTS']!, 'found.png') }))
    await mysql.getByText('root@127.0.0.1:33061/shop').waitFor({ timeout: 15_000 })
    if (process.env['SHOTS']) await page.screenshot({ path: join(process.env['SHOTS'], 'found.png') })
    // The password stays in the main process.
    expect(JSON.stringify(await page.evaluate(() => window.bridge.request('discover', [])))).not.toContain('testpw')
    await mysql.getByRole('button', { name: 'Connect' }).click()
    if (!process.env['KEYRING'] && linux) {
      const ask = page.getByRole('dialog', { name: 'Connect to tests mysql' })
      await ask.getByLabel(/^Password/).fill('testpw')
      await ask.getByRole('checkbox').uncheck()
      await ask.getByRole('button', { name: 'Connect' }).click()
    }
    await page.getByRole('treeitem', { name: /^items/ }).waitFor({ timeout: 10_000 })
    await page.getByRole('main').locator('.cm-content').waitFor()
  } finally {
    await app.close().catch(() => {})
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}, 60_000)
