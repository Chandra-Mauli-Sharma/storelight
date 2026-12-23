// Makes the npm packages from the apps in release/: one per system, and a small one that picks the right one.
// It does not publish anything. For an organization give a name: node npm/build.mjs @team/storelight
// With --built-here it packs only the systems that are in release/, for when each one is built on its own computer.
import { execFile } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = join(import.meta.dirname, '..')
const release = join(root, 'release')
const out = join(release, 'npm')
const builtHere = process.argv.includes('--built-here')
const name = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'storelight'
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const SYSTEMS = {
  'darwin-arm64': 'mac-arm64', 'darwin-x64': 'mac', 'win32-x64': 'win-unpacked', 'win32-arm64': 'win-arm64-unpacked', 'linux-x64': 'linux-unpacked', 'linux-arm64': 'linux-arm64-unpacked',
}
// Taken out by hand when it is decided where the packages go.
const common = { version, private: true, type: 'module', engines: { node: '>=20.6' }, license: 'UNLICENSED' }

function begin(folder, details) {
  mkdirSync(folder, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'storelight.mjs'), join(folder, 'storelight.mjs'))
  chmodSync(join(folder, 'storelight.mjs'), 0o755)
  writeFileSync(join(folder, 'package.json'), `${JSON.stringify({ ...details, ...common }, null, 2)}\n`)
}

rmSync(out, { recursive: true, force: true })
const missing = Object.values(SYSTEMS).filter((folder) => !existsSync(join(release, folder)))
if (missing.length && !(builtHere && missing.length < Object.keys(SYSTEMS).length)) throw new Error(`These have not been built: ${missing.join(', ')}`)

begin(join(out, 'storelight'), {
  name, description: 'Installs and updates Storelight, a desktop client for MySQL, MariaDB, PostgreSQL, SQL Server, SQLite, ClickHouse, MongoDB and Redis',
  bin: { storelight: 'storelight.mjs' }, files: ['storelight.mjs'], optionalDependencies: Object.fromEntries(Object.keys(SYSTEMS).map((s) => [`${name}-${s}`, version])),
})
writeFileSync(join(out, 'storelight', 'README.md'), readFileSync(join(import.meta.dirname, 'README.md'), 'utf8').replaceAll('npx storelight@', `npx ${name}@`))

for (const [system, folder] of Object.entries(SYSTEMS)) {
  if (missing.includes(folder)) continue
  const [os, cpu] = system.split('-')
  const to = join(out, `storelight-${system}`)
  // Each also works alone, which is how it can be tried before it is published.
  begin(to, { name: `${name}-${system}`, description: `Storelight for ${system}`, bin: { [`storelight-${system}`]: 'storelight.mjs' }, files: ['storelight.mjs', 'app', 'app.tar.xz'], os: [os], cpu: [cpu] })
  // npm drops the links that a Mac app has inside, so that one travels as an archive.
  if (os === 'darwin') await run('tar', ['-C', join(release, folder), '-cJf', join(to, 'app.tar.xz'), 'Storelight.app'], { env: { ...process.env, XZ_OPT: '-T0 -3' } })
  else {
    cpSync(join(release, folder), join(to, 'app'), { recursive: true })
    writeFileSync(join(to, 'app', 'storelight.json'), JSON.stringify({ id: 'com.dbclient.desktop', version }))
  }
}
