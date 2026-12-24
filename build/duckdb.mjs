// Fetches the part of DuckDB that is built for the system the app is packed for. npm installs only the one for
// this computer. Each is checked against package-lock.json, and put next to the app, where Node finds it.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = join(import.meta.dirname, '..')
const ARCHES = { 1: 'x64', 3: 'arm64' }

export default async function beforePack({ electronPlatformName, arch }) {
  if (!ARCHES[arch]) throw new Error(`There is no DuckDB for the processor type ${arch}.`)
  const name = `@duckdb/node-bindings-${electronPlatformName}-${ARCHES[arch]}`
  const { version, resolved, integrity } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages[`node_modules/${name}`]
  const all = join(root, 'release', 'duckdb', `${electronPlatformName}-${ARCHES[arch]}`)
  const folder = join(all, name)
  if (existsSync(join(folder, 'package.json')) && JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).version === version) return
  rmSync(all, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true })
  const response = await fetch(resolved)
  if (!response.ok) throw new Error(`${resolved} answered ${response.status}.`)
  const archive = Buffer.from(await response.arrayBuffer())
  if (`sha512-${createHash('sha512').update(archive).digest('base64')}` !== integrity) throw new Error(`${resolved} is not the file that package-lock.json names.`)
  const unpacking = run('tar', ['-xz', '--strip-components=1'], { cwd: folder })
  unpacking.child.stdin.end(archive)
  await unpacking
}
