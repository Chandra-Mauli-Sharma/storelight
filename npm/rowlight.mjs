#!/usr/bin/env node
// Puts Rowlight in the Applications folder, or updates it there, and opens it.
import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP = 'Rowlight.app'
const BUNDLE_ID = 'com.dbclient.desktop'
const here = dirname(fileURLToPath(import.meta.url))
const { version, name } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))

const HELP = `Rowlight ${version}, a client for MySQL, MariaDB, PostgreSQL and SQLite.

  npx ${name}@latest             install or update Rowlight, and open it
  npx ${name}@latest --no-open   install or update only
`

const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim()
const tryRun = (file, args) => { try { return run(file, args) } catch { return '' } }

/** The id and version of an installed app, or null when there is none. */
function installed(path) {
  if (!existsSync(path)) return null
  let plist = ''
  try { plist = readFileSync(join(path, 'Contents', 'Info.plist'), 'utf8') } catch { /* Treated as another app. */ }
  const read = (key) => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1] ?? ''
  return { id: read('CFBundleIdentifier'), version: read('CFBundleShortVersionString') }
}

function older(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map((n) => Number.parseInt(n, 10) || 0))
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

/** Where Rowlight is now, or the person's own Applications folder, which needs no administrator. */
function target() {
  const places = ['/Applications', join(homedir(), 'Applications')].map((folder) => join(process.env.ROWLIGHT_TEST_ROOT ?? '', folder, APP))
  return places.find((p) => installed(p)?.id === BUNDLE_ID) ?? places[1]
}

/** The app itself. AI tools may keep a helper running, which does not stop an update. */
const isRunning = (path) => run('ps', ['-axww', '-o', 'args=']).split('\n').some((line) => line.startsWith(join(path, 'Contents', 'MacOS', 'Rowlight')) && !line.includes('--mcp'))

function install(path) {
  const folder = dirname(path)
  mkdirSync(folder, { recursive: true })
  try { accessSync(folder, constants.W_OK) } catch { throw new Error(`You are not allowed to change ${folder}. Move ${APP} to the Applications folder in your home folder, then run this again.`) }
  // Unpacked next to its place, so the last step is a rename and never leaves half an app.
  const work = mkdtempSync(join(folder, '.rowlight-'))
  const old = join(work, 'old.app')
  try {
    run('tar', ['-xJf', join(here, 'app.tar.xz'), '-C', work])
    run('codesign', ['--verify', '--deep', '--strict', join(work, APP)])
    if (existsSync(path)) renameSync(path, old)
    try {
      renameSync(join(work, APP), path)
    } catch (error) {
      if (existsSync(old)) renameSync(old, path)
      throw error
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) return console.log(HELP)
  const unknown = args.find((a) => a !== '--no-open')
  if (unknown) throw new Error(`There is no option ${unknown}.\n\n${HELP}`)
  if (process.platform !== 'darwin') throw new Error('Rowlight is only packaged for macOS so far.')
  // Asked of the Mac, because Node itself may run translated.
  if (tryRun('sysctl', ['-n', 'hw.optional.arm64']) !== '1') throw new Error('Rowlight needs a Mac with Apple silicon.')

  const path = target()
  const now = installed(path)
  if (now && now.id !== BUNDLE_ID) throw new Error(`${path} is another app, so it was left alone.`)
  if (!now || older(now.version, version)) {
    if (now && isRunning(path)) throw new Error(`Rowlight ${now.version} is open. Quit it, then run this again to update to ${version}.`)
    console.log(now ? `Updating Rowlight from ${now.version} to ${version}` : `Installing Rowlight ${version}`)
    install(path)
    console.log(`Rowlight is in ${dirname(path)}`)
  } else console.log(`Rowlight ${now.version} is already installed in ${dirname(path)}`)
  if (!args.includes('--no-open')) run('open', [path])
}

try {
  main()
} catch (error) {
  console.error(error.stderr?.trim() || error.message)
  process.exitCode = 1
}
