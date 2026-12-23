// Makes the npm package from the signed app in release/mac-arm64. It does not publish anything.
// The name can be given, for a package that belongs to an organization: node npm/build.mjs @team/rowlight
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const out = join(root, 'release', 'npm')
const name = process.argv[2] ?? 'rowlight'
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
execFileSync('tar', ['-C', join(root, 'release', 'mac-arm64'), '-cJf', join(out, 'app.tar.xz'), 'Rowlight.app'], { env: { ...process.env, XZ_OPT: '-T0 -6' }, stdio: 'inherit' })
copyFileSync(join(import.meta.dirname, 'rowlight.mjs'), join(out, 'rowlight.mjs'))
chmodSync(join(out, 'rowlight.mjs'), 0o755)
writeFileSync(join(out, 'README.md'), readFileSync(join(import.meta.dirname, 'README.md'), 'utf8').replaceAll('npx rowlight@', `npx ${name}@`))
writeFileSync(join(out, 'package.json'), `${JSON.stringify({
  name, version, description: 'Installs and updates Rowlight, a desktop client for MySQL, MariaDB, PostgreSQL and SQLite',
  // Taken out by hand when it is decided where this goes.
  private: true,
  type: 'module', bin: { rowlight: 'rowlight.mjs' }, files: ['rowlight.mjs', 'app.tar.xz'], engines: { node: '>=18' }, license: 'UNLICENSED',
}, null, 2)}\n`)
