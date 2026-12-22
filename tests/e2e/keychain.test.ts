import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
    await rm(folder, { recursive: true, force: true })
  }
})
