import type { ElectronApplication, Page } from 'playwright-core'
import { expect, vi } from 'vitest'

/** Waits until the splash screen has given way to the main window. */
export function mainWindow(app: ElectronApplication): Promise<Page> {
  return vi.waitFor(() => {
    expect(app.windows().map((w) => new URL(w.url()).pathname)).toEqual(['/index.html'])
    return app.windows()[0]!
  }, { timeout: 15_000 })
}
