import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron } from 'playwright-core'
import { expect, it } from 'vitest'
import { mainWindow } from './window'

const flags = process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : []

it('shows the splash screen first, then only the main window', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'db-client-splash-'))
  const app = await _electron.launch({ args: ['.', ...flags], env: { ...(process.env as Record<string, string>), DB_CLIENT_USER_DATA: folder } })
  const visible = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).map((w) => new URL(w.webContents.getURL()).pathname))
  try {
    // Looking inside earlier can break the loading of Node's own modules, and then no page opens.
    await app.firstWindow()
    await expect.poll(visible, { interval: 20 }).toEqual(['/splash.html'])
    const { version } = JSON.parse(await readFile('package.json', 'utf8')) as { version: string }
    // Read from the build, because the splash screen can be gone before a test gets to look inside it.
    expect(await readFile('out/renderer/splash.html', 'utf8')).toContain(`<p>Version ${version}</p>`)
    const page = await mainWindow(app)
    expect(await visible()).toEqual(['/index.html'])
    await page.getByRole('heading', { name: 'Connect to a database' }).waitFor()
  } finally {
    await app.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
