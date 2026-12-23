// Makes the npm packages from the apps in release/: one per system, and a small one that picks the right one.
// It does not publish anything. For an organization give a name: node npm/build.mjs @team/rowlight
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
const name = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'rowlight'
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const SYSTEMS = {
  'darwin-arm64': 'mac-arm64', 'darwin-x64': 'mac', 'win32-x64': 'win-unpacked', 'win32-arm64': 'win-arm64-unpacked', 'linux-x64': 'linux-unpacked', 'linux-arm64': 'linux-arm64-unpacked',
}
// Taken out by hand when it is decided where the packages go.
const common = { version, private: true, type: 'module', engines: { node: '>=20.6' }, license: 'UNLICENSED' }

function begin(folder, details) {
  mkdirSync(folder, { recursive: true })
  copyFileSync(join(import.meta.dirname, 'rowlight.mjs'), join(folder, 'rowlight.mjs'))
  chmodSync(join(folder, 'rowlight.mjs'), 0o755)
  writeFileSync(join(folder, 'package.json'), `${JSON.stringify({ ...details, ...common }, null, 2)}\n`)
}

rmSync(out, { recursive: true, force: true })
const missing = Object.values(SYSTEMS).filter((folder) => !existsSync(join(release, folder)))
if (missing.length && !(builtHere && missing.length < Object.keys(SYSTEMS).length)) throw new Error(`These have not been built: ${missing.join(', ')}`)

begin(join(out, 'rowlight'), {
  name, description: 'Installs and updates Rowlight, a desktop client for MySQL, MariaDB, PostgreSQL, SQL Server and SQLite',
  bin: { rowlight: 'rowlight.mjs' }, files: ['rowlight.mjs'], optionalDependencies: Object.fromEntries(Object.keys(SYSTEMS).map((s) => [`${name}-${s}`, version])),
})
writeFileSync(join(out, 'rowlight', 'README.md'), readFileSync(join(import.meta.dirname, 'README.md'), 'utf8').replaceAll('npx rowlight@', `npx ${name}@`))

for (const [system, folder] of Object.entries(SYSTEMS)) {
  if (missing.includes(folder)) continue
  const [os, cpu] = system.split('-')
  const to = join(out, `rowlight-${system}`)
  // Each also works alone, which is how it can be tried before it is published.
  begin(to, { name: `${name}-${system}`, description: `Rowlight for ${system}`, bin: { [`rowlight-${system}`]: 'rowlight.mjs' }, files: ['rowlight.mjs', 'app', 'app.tar.xz'], os: [os], cpu: [cpu] })
  // npm drops the links that a Mac app has inside, so that one travels as an archive.
  if (os === 'darwin') await run('tar', ['-C', join(release, folder), '-cJf', join(to, 'app.tar.xz'), 'Rowlight.app'], { env: { ...process.env, XZ_OPT: '-T0 -3' } })
  else {
    cpSync(join(release, folder), join(to, 'app'), { recursive: true })
    writeFileSync(join(to, 'app', 'rowlight.json'), JSON.stringify({ id: 'com.dbclient.desktop', version }))
  }
}
