#!/usr/bin/env node
// Installs Rowlight for the person who runs it, or updates it, and opens it.
import { execFileSync, spawn } from 'node:child_process'
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BUNDLE_ID = 'com.dbclient.desktop'
const here = dirname(fileURLToPath(import.meta.url))
const { version, name, optionalDependencies = {} } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
const { platform, arch } = process

const HELP = `Rowlight ${version}, a client for MySQL, MariaDB, PostgreSQL, SQL Server and SQLite.

  npx ${name}@latest             install or update Rowlight, and open it
  npx ${name}@latest --no-open   install or update only
`

const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim()
const tryRun = (file, args) => { try { return run(file, args) } catch { return '' } }
const start = (file, cwd) => spawn(file, [], { cwd, detached: true, stdio: 'ignore' }).unref()

/** The package with the app for this computer. npm only downloads the one that fits. */
function payload() {
  const own = join(here, 'app')
  if (existsSync(own) || existsSync(`${own}.tar.xz`)) return here
  // The apps can have a scope that this package does not have, such as @someone/rowlight-linux-x64.
  const wanted = Object.keys(optionalDependencies).find((p) => p.endsWith(`rowlight-${platform}-${arch}`))
  try {
    if (!wanted) throw new Error()
    return dirname(fileURLToPath(import.meta.resolve(`${wanted}/package.json`)))
  } catch {
    throw new Error(`Rowlight has no version for this computer (${platform}, ${arch}).`)
  }
}

function older(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map((n) => Number.parseInt(n, 10) || 0))
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

const mac = {
  /** The id and version of an installed app, or null when there is none. */
  installed(path) {
    if (!existsSync(path)) return null
    let plist = ''
    try { plist = readFileSync(join(path, 'Contents', 'Info.plist'), 'utf8') } catch { /* Treated as another app. */ }
    const read = (key) => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1] ?? ''
    return { id: read('CFBundleIdentifier'), version: read('CFBundleShortVersionString') }
  },
  /** Where Rowlight is now, or the person's own Applications folder, which needs no administrator. */
  target() {
    // Node may run translated on Apple silicon, and would then install the slower app over the right one.
    if (arch === 'x64' && tryRun('sysctl', ['-n', 'hw.optional.arm64']) === '1') throw new Error('This Node.js is made for Intel Macs, and this Mac has Apple silicon. Install Node.js for Apple silicon, then run this again.')
    const places = ['/Applications', join(homedir(), 'Applications')].map((folder) => join(process.env.ROWLIGHT_TEST_ROOT ?? '', folder, 'Rowlight.app'))
    return places.find((p) => mac.installed(p)?.id === BUNDLE_ID) ?? places[1]
  },
  /** AI tools may keep a helper running, which does not stop an update. */
  isRunning: (path) => run('ps', ['-axww', '-o', 'args=']).split('\n').some((line) => line.startsWith(join(path, 'Contents', 'MacOS', 'Rowlight')) && !line.includes('--mcp')),
  unpack(from, work) {
    run('tar', ['-xJf', join(from, 'app.tar.xz'), '-C', work])
    run('codesign', ['--verify', '--deep', '--strict', join(work, 'Rowlight.app')])
    return join(work, 'Rowlight.app')
  },
  finish() {},
  open: (path) => void run('open', [path]),
}

/** Windows and Linux keep the app in a plain folder, with a note of what it is. */
const folderApp = {
  installed(path) {
    if (!existsSync(path)) return null
    try { return JSON.parse(readFileSync(join(path, 'rowlight.json'), 'utf8')) } catch { return { id: '', version: '' } }
  },
  unpack(from, work) {
    cpSync(join(from, 'app'), join(work, 'app'), { recursive: true })
    return join(work, 'app')
  },
}

const windows = {
  ...folderApp,
  target: () => join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'Rowlight'),
  // Windows cannot replace a program that runs, not even the helper of an AI tool.
  isRunning: () => /rowlight\.exe/i.test(run('tasklist', ['/FI', 'IMAGENAME eq Rowlight.exe', '/FO', 'CSV', '/NH'])),
  finish(path) {
    tryRun('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Rowlight.lnk')); $s.TargetPath = '${join(path, 'Rowlight.exe').replaceAll("'", "''")}'; $s.WorkingDirectory = '${path.replaceAll("'", "''")}'; $s.Save()`])
  },
  open: (path) => start(join(path, 'Rowlight.exe'), path),
}

const dataHome = () => process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
const linux = {
  ...folderApp,
  target: () => join(dataHome(), 'rowlight'),
  isRunning: (path) => run('ps', ['-eww', '-o', 'args=']).split('\n').some((line) => line.startsWith(join(path, 'rowlight')) && !line.includes('--mcp')),
  finish(path) {
    const menu = join(dataHome(), 'applications')
    mkdirSync(menu, { recursive: true })
    const quoted = `"${join(path, 'rowlight').replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')}"`
    writeFileSync(join(menu, 'rowlight.desktop'), `[Desktop Entry]\nType=Application\nName=Rowlight\nComment=Client for MySQL, MariaDB, PostgreSQL, SQL Server and SQLite\nExec=${quoted}\nIcon=${join(path, 'resources', 'icon.png')}\nCategories=Development;Database;\nStartupWMClass=DB Client\n`)
  },
  open(path) {
    // Ubuntu lets only named programs use the sandbox that keeps the interface away from the system.
    const read = (file) => { try { return readFileSync(join(process.env.ROWLIGHT_TEST_ROOT ?? '', file), 'utf8').trim() } catch { return '' } }
    if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' && !read('/etc/apparmor.d/rowlight').includes(join(path, 'rowlight'))) {
      throw new Error(`Rowlight is installed, but this system needs your permission before its sandbox can start. Run this once, then open Rowlight:

sudo tee /etc/apparmor.d/rowlight >/dev/null <<'END'
abi <abi/4.0>,
include <tunables/global>
profile rowlight "${join(path, 'rowlight')}" flags=(unconfined) {
  userns,
}
END
sudo apparmor_parser -r /etc/apparmor.d/rowlight`)
    }
    start(join(path, 'rowlight'), path)
  },
}

function install(system, from, path) {
  const folder = dirname(path)
  mkdirSync(folder, { recursive: true })
  try { accessSync(folder, constants.W_OK) } catch { throw new Error(`You are not allowed to change ${folder}.${platform === 'darwin' ? ' Move Rowlight to the Applications folder in your home folder, then run this again.' : ''}`) }
  // Unpacked next to its place, so the last step is a rename and never leaves half an app.
  const work = mkdtempSync(join(folder, '.rowlight-'))
  const old = join(work, 'old')
  try {
    const fresh = system.unpack(from, work)
    if (existsSync(path)) renameSync(path, old)
    try {
      renameSync(fresh, path)
    } catch (error) {
      if (existsSync(old)) renameSync(old, path)
      throw error
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  system.finish(path)
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) return console.log(HELP)
  const unknown = args.find((a) => a !== '--no-open')
  if (unknown) throw new Error(`There is no option ${unknown}.\n\n${HELP}`)
  const system = { darwin: mac, win32: windows, linux }[platform]
  if (!system) throw new Error(`Rowlight has no version for this computer (${platform}, ${arch}).`)

  const from = payload()
  const path = system.target()
  const now = system.installed(path)
  if (now && now.id !== BUNDLE_ID) throw new Error(`${path} is something else, so it was left alone.`)
  if (!now || older(now.version, version)) {
    if (now && system.isRunning(path)) throw new Error(`Rowlight ${now.version} is open${platform === 'win32' ? ', or an AI tool is using it' : ''}. Quit it, then run this again to update to ${version}.`)
    console.log(now ? `Updating Rowlight from ${now.version} to ${version}` : `Installing Rowlight ${version}`)
    install(system, from, path)
    console.log(`Rowlight is in ${platform === 'darwin' ? dirname(path) : path}`)
  } else console.log(`Rowlight ${now.version} is already installed in ${platform === 'darwin' ? dirname(path) : path}`)
  if (!args.includes('--no-open')) system.open(path)
}

try {
  main()
} catch (error) {
  console.error(error.stderr?.trim() || error.message)
  process.exitCode = 1
}
