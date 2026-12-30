#!/usr/bin/env node
// Installs Storelight for the person who runs it, or updates it, and opens it.
import { execFileSync, spawn } from 'node:child_process'
import { accessSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BUNDLE_ID = 'com.dbclient.desktop'
const here = dirname(fileURLToPath(import.meta.url))
const { version, name, optionalDependencies = {} } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
const { platform, arch } = process

const HELP = `Storelight ${version}, a client for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite, DuckDB, ClickHouse, BigQuery, Snowflake, Trino, InfluxDB, Kafka, MongoDB, CouchDB, Qdrant, Neo4j, Cassandra, DynamoDB, Firestore, Elasticsearch and Redis.

  npx ${name}@latest             install or update Storelight, and open it
  npx ${name}@latest --no-open   install or update only
  npx ${name}@latest --mcp       for an AI tool: install Storelight if needed, and connect to its MCP server

  npx ${name} query <connection or file> "<query>"   run a query here, without opening the app
  npx ${name} check <files or folders>               look over migration files for changes that lose data or stop an app
  npx ${name} --version                              which version this is
  npx ${name} help                                   everything else that works in a terminal
`

const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim()
const tryRun = (file, args) => { try { return run(file, args) } catch { return '' } }
const start = (file, cwd) => spawn(file, [], { cwd, detached: true, stdio: 'ignore' }).unref()

/** Fetches a package that is missing, with the npm that started this. */
function download(wanted, node_modules) {
  const npm = process.env.npm_execpath?.replace(/npx-cli\.js$/, 'npm-cli.js')
  if (!npm || !existsSync(npm)) return
  console.error('Downloading the rest of Storelight…')
  // Nothing may be written to the output, where --mcp speaks to an AI tool.
  try { execFileSync(process.execPath, [npm, 'install', '--no-save', '--no-audit', '--no-fund', wanted], { cwd: dirname(node_modules), stdio: ['ignore', 2, 2] }) } catch { /* The caller sees that it is still not there. */ }
}

/** The package with the app for this computer. npm only downloads the one that fits. */
function payload() {
  const own = join(here, 'app')
  if (existsSync(own) || existsSync(`${own}.tar.xz`)) return here
  // The apps can have a scope that this package does not have, such as @someone/storelight-linux-x64.
  const wanted = Object.keys(optionalDependencies).find((p) => p.endsWith(`storelight-${platform}-${arch}`))
  if (!wanted) throw new Error(`Storelight has no version for this computer (${platform}, ${arch}).`)
  try { return dirname(fileURLToPath(import.meta.resolve(`${wanted}/package.json`))) } catch { /* It is missing. */ }
  const path = join(dirname(name.startsWith('@') ? dirname(here) : here), wanted)
  // npm says nothing when this download stops halfway, and npx would use what is left again and again.
  download(`${wanted}@${optionalDependencies[wanted]}`, dirname(dirname(path)))
  if (!existsSync(join(path, 'package.json'))) throw new Error(`The download of Storelight did not finish. The disk may be full, or the connection was lost. It needs about 1 GB while it installs.\nTry again with: npx ${name}@latest`)
  return path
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
  /** Where Storelight is now, or the person's own Applications folder, which needs no administrator. */
  target() {
    // Node may run translated on Apple silicon, and would then install the slower app over the right one.
    if (arch === 'x64' && tryRun('sysctl', ['-n', 'hw.optional.arm64']) === '1') throw new Error('This Node.js is made for Intel Macs, and this Mac has Apple silicon. Install Node.js for Apple silicon, then run this again.')
    const places = ['/Applications', join(homedir(), 'Applications')].map((folder) => join(process.env.STORELIGHT_TEST_ROOT ?? '', folder, 'Storelight.app'))
    return places.find((p) => mac.installed(p)?.id === BUNDLE_ID) ?? places[1]
  },
  /** Where the app is under the name it had before 1.22. */
  former: () => ['/Applications', join(homedir(), 'Applications')].map((folder) => join(process.env.STORELIGHT_TEST_ROOT ?? '', folder, 'Rowlight.app')),
  /** AI tools may keep a helper running, which does not stop an update. */
  isRunning: (path) => run('ps', ['-axww', '-o', 'args=']).split('\n').some((line) => line.startsWith(join(path, 'Contents', 'MacOS', basename(path, '.app'))) && !line.includes('--mcp')),
  unpack(from, work) {
    run('tar', ['-xJf', join(from, 'app.tar.xz'), '-C', work])
    run('codesign', ['--verify', '--deep', '--strict', join(work, 'Storelight.app')])
    return join(work, 'Storelight.app')
  },
  finish() {},
  forget() {},
  open: (path) => void run('open', [path]),
}

/** Windows and Linux keep the app in a plain folder, with a note of what it is. */
const folderApp = {
  installed(path) {
    if (!existsSync(path)) return null
    // The note has the name of the app, which was Rowlight before 1.22.
    try { return JSON.parse(readFileSync(join(path, `${basename(path).toLowerCase()}.json`), 'utf8')) } catch { return { id: '', version: '' } }
  },
  unpack(from, work) {
    cpSync(join(from, 'app'), join(work, 'app'), { recursive: true })
    return join(work, 'app')
  },
}

const windows = {
  ...folderApp,
  target: () => join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'Storelight'),
  former: () => [join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'Rowlight')],
  // Windows cannot replace a program that runs, not even the helper of an AI tool.
  isRunning: (path) => run('tasklist', ['/FI', `IMAGENAME eq ${basename(path)}.exe`, '/FO', 'CSV', '/NH']).toLowerCase().includes(`${basename(path)}.exe`.toLowerCase()),
  forget: () => tryRun('powershell', ['-NoProfile', '-NonInteractive', '-Command', "Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath('Programs')) 'Rowlight.lnk')"]),
  finish(path) {
    tryRun('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Storelight.lnk')); $s.TargetPath = '${join(path, 'Storelight.exe').replaceAll("'", "''")}'; $s.WorkingDirectory = '${path.replaceAll("'", "''")}'; $s.Save()`])
  },
  open: (path) => start(join(path, 'Storelight.exe'), path),
}

const dataHome = () => process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
const linux = {
  ...folderApp,
  target: () => join(dataHome(), 'storelight'),
  former: () => [join(dataHome(), 'rowlight')],
  isRunning: (path) => run('ps', ['-eww', '-o', 'args=']).split('\n').some((line) => line.startsWith(join(path, basename(path))) && !line.includes('--mcp')),
  forget: () => rmSync(join(dataHome(), 'applications', 'rowlight.desktop'), { force: true }),
  finish(path) {
    const menu = join(dataHome(), 'applications')
    mkdirSync(menu, { recursive: true })
    const quoted = `"${join(path, 'storelight').replace(/["`$\\]/g, '\\$&').replaceAll('\\', '\\\\').replaceAll('%', '%%')}"`
    writeFileSync(join(menu, 'storelight.desktop'), `[Desktop Entry]\nType=Application\nName=Storelight\nComment=Client for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite, DuckDB, ClickHouse, BigQuery, Snowflake, Trino, InfluxDB, Kafka, MongoDB, CouchDB, Qdrant, Neo4j, Cassandra, DynamoDB, Elasticsearch and Redis\nExec=${quoted}\nIcon=${join(path, 'resources', 'icon.png')}\nCategories=Development;Database;\nStartupWMClass=DB Client\n`)
  },
  open(path) {
    // Ubuntu lets only named programs use the sandbox that keeps the interface away from the system.
    const read = (file) => { try { return readFileSync(join(process.env.STORELIGHT_TEST_ROOT ?? '', file), 'utf8').trim() } catch { return '' } }
    if (read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') === '1' && !read('/etc/apparmor.d/storelight').includes(join(path, 'storelight'))) {
      throw new Error(`Storelight is installed, but this system needs your permission before its sandbox can start. Run this once, then open Storelight:

sudo tee /etc/apparmor.d/storelight >/dev/null <<'END'
abi <abi/4.0>,
include <tunables/global>
profile storelight "${join(path, 'storelight')}" flags=(unconfined) {
  userns,
}
END
sudo apparmor_parser -r /etc/apparmor.d/storelight`)
    }
    start(join(path, 'storelight'), path)
  },
}

function install(system, from, path) {
  const folder = dirname(path)
  mkdirSync(folder, { recursive: true })
  try { accessSync(folder, constants.W_OK) } catch { throw new Error(`You are not allowed to change ${folder}.${platform === 'darwin' ? ' Move Storelight to the Applications folder in your home folder, then run this again.' : ''}`) }
  // Unpacked next to its place, so the last step is a rename and never leaves half an app.
  const work = mkdtempSync(join(folder, '.storelight-'))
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

/** These are answered in the terminal, by src/main/cli.ts. */
const COMMANDS = ['connections', 'queries', 'tables', 'query', 'help']
// Without a window there is no page to keep apart, and no screen is needed.
const PLAIN = platform === 'linux' ? ['--ozone-platform=headless', '--disable-gpu', '--log-level=3', '--no-sandbox'] : ['--log-level=3']

/** The program itself, which with --mcp only passes messages between an AI tool and the open app. */
function serve(path, args = ['--mcp']) {
  const program = platform === 'darwin' ? join(path, 'Contents', 'MacOS', 'Storelight') : join(path, platform === 'win32' ? 'Storelight.exe' : 'storelight')
  // A program with windows cannot write to the console of Windows by itself, so its words pass through here.
  const through = platform === 'win32' && args.includes('--cli')
  const child = spawn(program, args, through ? { stdio: [process.stdin.isTTY ? 'ignore' : 'inherit', 'pipe', 'pipe'], env: { ...process.env, ...(process.stdout.isTTY ? { STORELIGHT_TTY: '1' } : {}) } } : { stdio: 'inherit' })
  child.stdout?.pipe(process.stdout)
  child.stderr?.pipe(process.stderr)
  child.on('error', (error) => { console.error(error.message); process.exitCode = 1 })
  child.on(through ? 'close' : 'exit', (code) => process.exit(code ?? 1))
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))
}

function main() {
  const args = process.argv.slice(2)
  if (args.length === 1 && /^(?:--version|-v)$/.test(args[0])) return console.log(version)
  if (args[0] === '--help' || args[0] === '-h') return console.log(HELP)
  // Looks over files only, so it needs neither the app nor a download.
  if (args[0] === 'check') return void import('./check.mjs').then((m) => { process.exitCode = m.runCheck(args.slice(1)) }, (error) => { console.error(error.message); process.exitCode = 2 })
  const asks = COMMANDS.includes(args[0])
  const unknown = !asks && args.find((a) => a !== '--no-open' && a !== '--mcp')
  if (unknown) throw new Error(`There is no option ${unknown}.\n\n${HELP}`)
  const system = { darwin: mac, win32: windows, linux }[platform]
  if (!system) throw new Error(`Storelight has no version for this computer (${platform}, ${arch}).`)

  const from = payload()
  const path = system.target()
  const now = system.installed(path)
  const formerly = system.former().filter((p) => system.installed(p)?.id === BUNDLE_ID)
  if (formerly.some((p) => system.isRunning(p))) throw new Error(`Rowlight is open${platform === 'win32' ? ', or an AI tool is using it' : ''}. It is called Storelight now. Quit it, then run this again.`)
  if (now && now.id !== BUNDLE_ID) throw new Error(`${path} is something else, so it was left alone.`)
  if (asks) {
    if (now && older(now.version, '1.63.0')) throw new Error(`Storelight ${now.version} cannot do this yet. Update it with: npx ${name}@latest`)
    if (!now) {
      console.error(`Installing Storelight ${version}`)
      install(system, from, path)
    }
    return serve(path, [...PLAIN, '--cli', ...args])
  }
  if (args.includes('--mcp')) {
    // An AI tool reads what is written here, so only its messages may go there. It also starts this often, which is no time for an update.
    if (!now) {
      console.error(`Installing Storelight ${version}`)
      install(system, from, path)
      console.error('Open Storelight, and turn on MCP there.')
    }
    return serve(path)
  }
  if (!now || older(now.version, version)) {
    if (now && system.isRunning(path)) throw new Error(`Storelight ${now.version} is open${platform === 'win32' ? ', or an AI tool is using it' : ''}. Quit it, then run this again to update to ${version}.`)
    console.log(now ? `Updating Storelight from ${now.version} to ${version}` : `Installing Storelight ${version}`)
    install(system, from, path)
    console.log(`Storelight is in ${platform === 'darwin' ? dirname(path) : path}`)
  } else console.log(`Storelight ${now.version} is already installed in ${platform === 'darwin' ? dirname(path) : path}`)
  for (const before of formerly) {
    try {
      rmSync(before, { recursive: true })
      system.forget()
      console.log(`It takes the place of Rowlight, which was the name of this app. Your connections are kept. If an AI tool uses it, copy the new command from AI access.`)
    } catch { console.log(`Rowlight was the name of this app. You can delete the old one in ${before}`) }
  }
  if (!now) console.log(`From now on, open it from ${{ darwin: `the Applications folder${path.startsWith(join(process.env.STORELIGHT_TEST_ROOT ?? '', homedir())) ? ' in your home folder' : ''}, or with Spotlight`, win32: 'the Start menu' }[platform] ?? 'the menu of your applications'}`)
  if (!args.includes('--no-open')) system.open(path)
}

try {
  main()
} catch (error) {
  console.error(error.stderr?.trim() || error.message)
  process.exitCode = 1
}
