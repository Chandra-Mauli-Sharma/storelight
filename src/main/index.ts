import { join, normalize, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, session, shell, Tray, utilityProcess, type BrowserWindowConstructorOptions, type MenuItemConstructorOptions } from 'electron'
import type { MenuCommand } from '../shared/api'
import { accelerator, keysOf } from '../shared/keys'
import { setDuckdbProcess } from '../core/duckdb'
import { setSqliteProcess } from '../core/sqlite'
import { App } from './handlers'
import { runBridge } from '../mcp/bridge'
import { runCli } from './cli'
import { log, startLog } from './log'
import { pageUrl } from './updates'
import { Profiles } from './profiles'
import { showSplash } from './splash'
import de from '../renderer/src/words/de.json'
import es from '../renderer/src/words/es.json'
import fr from '../renderer/src/words/fr.json'
import hi from '../renderer/src/words/hi.json'
import pt from '../renderer/src/words/pt.json'
import zh from '../renderer/src/words/zh.json'
import { runVault } from './vault'
import { Windows } from './windows'

const DEV_URL = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL']
// `app.name` is still "DB Client", the name before 1.2 (it was Rowlight until 1.22). The data folder and the keychain entry depend
// on it, so it must not change. Anything a person reads uses this name instead.
const APP_NAME = 'Storelight'
const ORIGIN = 'app://db-client'
const RENDERER = join(import.meta.dirname, '../renderer')

// Tests use a throwaway folder so that they never touch real connections.
const testFolder = app.isPackaged ? undefined : process.env['DB_CLIENT_USER_DATA']
if (testFolder) app.setPath('userData', testFolder)
// Playwright turns the real keychain off, so the keychain test turns it back on.
const testKeychain = app.isPackaged ? undefined : process.env['DB_CLIENT_PASSWORD_STORE']
if (testKeychain) app.commandLine.appendSwitch('password-store', testKeychain)

// Chromium would otherwise look for component updates that this app never uses.
app.commandLine.appendSwitch('disable-component-update')
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

setSqliteProcess(() => {
  const child = utilityProcess.fork(join(import.meta.dirname, 'sqliteHost.js'), [], { serviceName: 'Storelight SQLite', stdio: 'ignore' })
  return {
    send: (message) => child.postMessage(message),
    onMessage: (listener) => void child.on('message', listener),
    onExit: (listener) => void child.on('exit', listener),
    kill: () => void child.kill(),
  }
})

setDuckdbProcess(() => {
  const child = utilityProcess.fork(join(import.meta.dirname, 'duckdbHost.js'), [], { serviceName: 'Storelight DuckDB', stdio: 'ignore' })
  return {
    send: (message) => child.postMessage(message),
    onMessage: (listener) => void child.on('message', listener),
    onExit: (listener) => void child.on('exit', listener),
    kill: () => void child.kill(),
  }
})

let window: BrowserWindow | null = null
const windows = new Windows(() => windowOptions(), `${DEV_URL ?? `${ORIGIN}/index.html`}?window=1`, (connection, tab) => state!.handle('closeTab', [connection, tab]), (tabs) => state!.forgetTabs(tabs))
let state: App | null = null
let quitting = false
/** What every window may be waiting for. The rest is only for the main one. */
const TO_ALL = new Set(['approval-ended', 'phone-changed', 'ai-changed', 'assistant-text', 'tool-question-ended', 'schedules-changed', 'live'])
let tray: Tray | null = null
let inTray = false
let interfaceReady = (): void => window?.show()

const isOurs = (url: string): boolean => url.startsWith(`${ORIGIN}/`) || (DEV_URL !== undefined && url.startsWith(DEV_URL))

const windowOptions = (): BrowserWindowConstructorOptions => ({
  width: 1360, height: 860, minWidth: 900, minHeight: 560, show: false, title: APP_NAME,
  titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
  trafficLightPosition: { x: 18, y: 18 },
  // Linux takes the icon from the window. The other systems take it from the app.
  ...(process.platform === 'linux' && app.isPackaged ? { icon: join(process.resourcesPath, 'icon.png') } : {}),
  backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f1214' : '#eceff0',
  webPreferences: {
    preload: join(import.meta.dirname, '../preload/index.cjs'),
    contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false,
  },
})

function createWindow(): void {
  interfaceReady = () => window?.show()
  window = new BrowserWindow(windowOptions())
  windows.main = window
  window.on('close', (event) => {
    if (quitting) return
    if (tray) {
      // Everything stays as it is, so there is nothing to lose.
      event.preventDefault()
      inTray = true
      return window?.hide()
    }
    if (!confirmLeaving()) event.preventDefault()
  })
  window.on('closed', () => {
    window = windows.main = null
    windows.closeAll()
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    log('error', `The interface stopped: ${details.reason}`)
    if (details.reason !== 'clean-exit') window?.reload()
  })
  window.loadURL(DEV_URL ?? `${ORIGIN}/index.html`).catch((error: Error) => log('error', `The interface did not load: ${error.message}`))
}

function showWindow(): void {
  inTray = false
  if (!window) return createWindow()
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

/** Puts the app in the menu bar of a Mac or in the tray, or takes it away, as the settings say. */
function updateTray(): void {
  if (!state?.keepRunning) {
    if (!tray) return
    tray.destroy()
    tray = null
    // Without it, a hidden window could not be opened again.
    if (inTray) showWindow()
    return
  }
  if (tray) return
  try {
    const mac = process.platform === 'darwin'
    const image = nativeImage.createFromPath(join(RENDERER, mac ? 'trayTemplate.png' : 'tray.png'))
    if (mac) image.setTemplateImage(true)
    tray = new Tray(image)
    tray.setToolTip(APP_NAME)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `Open ${APP_NAME}`, click: showWindow },
      { label: 'Schedules…', click: () => { showWindow(); window?.webContents.send('menu', 'schedules' satisfies MenuCommand) } },
      { type: 'separator' }, { label: `Quit ${APP_NAME}`, click: () => app.quit() },
    ]))
    if (!mac) tray.on('click', showWindow)
  } catch (error) {
    log('error', `The tray icon did not show: ${(error as Error).message}`)
  }
}

function confirmLeaving(): boolean {
  const pending = state?.pendingWork()
  if (!pending || !window) return true
  if (!window.isVisible()) window.show()
  const choice = dialog.showMessageBoxSync(window, {
    type: 'warning', message: `You have ${pending}.`, detail: 'It will be lost if you close now.',
    buttons: ['Keep working', 'Close and lose it'], defaultId: 0, cancelId: 0,
  })
  return choice === 1
}

/** The labels in the language of the person. What the system adds by itself is in the language of the system. */
const inWords = (items: MenuItemConstructorOptions[], words: Record<string, string>): MenuItemConstructorOptions[] => items.map((i) => ({
  ...i, ...(i.label && words[i.label] ? { label: words[i.label]! } : {}), ...(Array.isArray(i.submenu) ? { submenu: inWords(i.submenu, words) } : {}),
}))

function buildMenu(): void {
  const custom = state?.keys ?? {}
  const send = (command: MenuCommand) => (): void => windows.front()?.webContents.send('menu', command)
  const mac = process.platform === 'darwin'
  /** What a menu item sends, and the keys that do the same. */
  const does = (command: MenuCommand): Pick<MenuItemConstructorOptions, 'click' | 'accelerator'> => {
    const keys = keysOf(command, custom, mac)
    return { click: send(command), ...(keys ? { accelerator: accelerator(keys) } : {}) }
  }
  const template: MenuItemConstructorOptions[] = [
    ...(mac
      ? [{
          label: APP_NAME,
          submenu: [
            { role: 'about', label: `About ${APP_NAME}` }, { type: 'separator' }, { label: 'Settings…', ...does('settings') },
            { type: 'separator' }, { role: 'hide', label: `Hide ${APP_NAME}` }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit', label: `Quit ${APP_NAME}` },
          ],
        } satisfies MenuItemConstructorOptions]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Query', ...does('new-query') },
        { label: 'New Connection…', ...does('new-connection') },
        { label: 'Find Databases on This Computer…', ...does('find-servers') },
        { label: 'Bring Over Connections…', ...does('bring-connections') },
        { type: 'separator' },
        { label: 'Take Everything to Another Computer…', ...does('move-out') },
        { label: 'Bring in from Another Computer…', ...does('move-in') },
        { type: 'separator' },
        { label: 'Open SQL File…', ...does('open-file') },
        { label: 'Query Data Files…', ...does('query-files') },
        { label: 'Save', ...does('save-file') },
        { type: 'separator' },
        { label: 'Reopen Closed Tab', ...does('reopen-tab') },
        { label: 'Close Tab', ...does('close-tab') },
        ...(mac ? [] : ([{ label: 'Settings…', ...does('settings') }, { role: 'quit' }] satisfies MenuItemConstructorOptions[])),
      ],
  },
    { role: 'editMenu' },
    {
      label: 'Query',
      submenu: [
        { label: 'Run Current Statement', ...does('run') },
        { label: 'Run All', ...does('run-all') },
        { label: 'Explain', ...does('explain') },
        { label: 'Ask AI', ...does('ask-ai') },
        { label: 'Write Query from Comment', ...does('write-query') },
        { label: 'Stop', ...does('cancel') },
        { type: 'separator' },
        { label: 'Format SQL', ...does('format') },
        { label: 'Rename in This Query', ...does('rename') },
        { label: 'Translate to Another Database…', ...does('translate') },
        { label: 'Speed Test of Two Queries…', ...does('race') },
        { type: 'separator' },
        { label: 'Save Query…', ...does('save-query') },
        { label: 'Saved Queries…', ...does('saved-queries') },
      ],
  },
    {
      label: 'View',
      submenu: [
        { label: 'Search…', ...does('go-to') },
        { label: 'History', ...does('history') },
        { label: 'Dashboards…', ...does('dashboards') },
        { label: 'Notebooks…', ...does('notebooks') },
        { label: 'Schedules…', ...does('schedules') },
        { label: 'Plugins…', ...does('plugins') },
        { label: 'Your Phone…', ...does('phone') },
        { label: 'MCP for AI Tools', ...does('ai-access') },
        { label: 'Show or Hide Sidebar', ...does('sidebar') },
        { label: 'Two Tabs Side by Side', ...does('beside') },
        { label: 'Move Tab to a New Window', ...does('own-window') },
        { type: 'separator' },
        { label: 'Next Tab', ...does('next-tab') },
        { label: 'Previous Tab', ...does('previous-tab') },
        { type: 'separator' },
        { label: 'Refresh', ...does('refresh') },
        { type: 'separator' },
        { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'resetZoom' }, { type: 'separator' }, { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : ([{ role: 'toggleDevTools' }] satisfies MenuItemConstructorOptions[])),
      ],
  },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Keyboard Shortcuts', ...does('shortcuts') }, { type: 'separator' },
      ...([['Guide', 'guide'], ['What’s New', 'news'], ['Report a Problem…', 'problem']] as const).map(([label, page]) => ({ label, click: () => void shell.openExternal(pageUrl(page)) })),
    ] },
  ]
  const words = { de, es, fr, hi, pt, zh, en: null }[state?.language ?? 'en']
  const said = words ? inWords(template, words) : template
  Menu.setApplicationMenu(Menu.buildFromTemplate(said))
}

if (process.argv.includes('--mcp')) runBridge(app.getPath('userData'))
else if (process.argv.includes('--cli')) runCli(app.getPath('userData'), process.argv.slice(process.argv.indexOf('--cli') + 1))
else if (process.argv.includes('--vault')) runVault()
else if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (window) showWindow()
  })

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // The page may only load itself again, which it does for another language.
    contents.on('will-navigate', (event) => { if (event.url !== contents.getURL() || !isOurs(event.url)) event.preventDefault() })
    contents.on('will-attach-webview', (event) => event.preventDefault())
  })

  void app.whenReady().then(() => {
    const folder = app.getPath('userData')
    startLog(join(folder, 'logs'))
    log('info', `${APP_NAME} ${app.getVersion()} started`)

    protocol.handle('app', (request) => {
      const path = normalize(join(RENDERER, decodeURIComponent(new URL(request.url).pathname)))
      if (!path.startsWith(RENDERER + sep)) return new Response('Not found', { status: 404 })
      return net.fetch(pathToFileURL(path).toString())
    })
    // Stops Chromium from downloading spelling dictionaries.
    session.defaultSession.setSpellCheckerLanguages([])
    session.defaultSession.setSpellCheckerEnabled(false)
    // The interface never needs the network, the camera, or anything else.
    // Only what `"+y` and `"+p` of Vim need.
    const allowed = (permission: string): boolean => permission === 'clipboard-read' || permission === 'clipboard-sanitized-write'
    session.defaultSession.setPermissionRequestHandler((_contents, permission, decide) => decide(allowed(permission)))
    session.defaultSession.setPermissionCheckHandler((_contents, permission) => allowed(permission))

    state = new App(
      folder,
      new Profiles(folder),
      windows,
      (progress) => windows.tell('export-progress', progress),
      {
        notify: (channel, value) => {
          if (TO_ALL.has(channel)) windows.tell(channel, value)
          else (channel === 'tool-question' ? windows.current() : window)?.webContents.send(channel, value)
        },
        attention: () => {
          if (window?.isMinimized()) window.restore()
          window?.show()
          app.focus({ steal: true })
        },
      },
    )
    void state.ai.start()
    state.schedules.start()
    state.health.start()
    void state.phone.start()
    state.settingsChanged = updateTray
    state.keysChanged = buildMenu
    ipcMain.handle('request', (event, name: string, args: unknown[]) => {
      if (event.senderFrame !== event.sender.mainFrame || !isOurs(event.senderFrame?.url ?? '')) throw new Error('Refused')
      return windows.from(event.sender, () => state!.handle(name, args))
    })
    app.setAboutPanelOptions({ applicationName: APP_NAME, applicationVersion: app.getVersion() })
    ipcMain.on('ready', (event) => {
      if (event.sender === window?.webContents) interfaceReady()
      else windows.ready(event.sender)
    })
    buildMenu()
    const endSplash = showSplash(`${DEV_URL ?? ORIGIN}/splash.html`, () => window?.show())
    createWindow()
    interfaceReady = endSplash
    updateTray()
    app.on('activate', () => {
      if (!window || inTray) showWindow()
    })
  })

  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    if (!confirmLeaving()) return
    quitting = true
    const deadline = new Promise<void>((resolve) => setTimeout(resolve, 4000))
    void Promise.race([state?.shutdown() ?? Promise.resolve(), deadline]).finally(() => app.quit())
  })
  app.on('window-all-closed', () => app.quit())
}

process.on('unhandledRejection', (reason) => log('error', `Unhandled: ${reason instanceof Error ? reason.message : 'unknown'}`))
process.on('uncaughtException', (error) => log('error', `Uncaught: ${error.message}`))
