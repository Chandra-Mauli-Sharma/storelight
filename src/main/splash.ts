import { BrowserWindow } from 'electron'
import { log } from './log'

// Long enough to see the store light up, so that a fast start does not look like a flicker.
const SHORTEST = 1200
// The main window appears by then even if the interface never says that it is ready.
const LONGEST = 10_000

/** Shows the splash screen at once. Call the result to replace it with the main window. */
export function showSplash(url: string, reveal: () => void): () => void {
  const started = Date.now()
  let done = false
  const splash = new BrowserWindow({
    width: 560, height: 330, center: true, show: false, frame: false, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
    title: 'Storelight is starting', backgroundColor: '#0b5351',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, javascript: false, spellcheck: false },
  })
  splash.once('ready-to-show', () => { if (!done) splash.show() })
  splash.loadURL(url).catch((error: Error) => log('error', `The splash screen did not load: ${error.message}`))

  const finish = (): void => {
    if (done) return
    done = true
    clearTimeout(limit)
    reveal()
    if (!splash.isDestroyed()) splash.destroy()
  }
  const limit = setTimeout(finish, LONGEST)
  return () => { setTimeout(finish, Math.max(0, SHORTEST - (Date.now() - started))) }
}
