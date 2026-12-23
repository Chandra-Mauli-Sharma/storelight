#!/usr/bin/env node
// Publishes the Rowlight packages that are in the same folder as this file.
//   node publish.mjs public         for everyone, as `npx rowlight@latest`. The apps go under the npm user who publishes,
//                                   as @user/rowlight-linux-x64, because npm takes several new names without a scope for spam.
//   node publish.mjs @my-team       only for members of that npm organization, as `npx @my-team/rowlight@latest`
// It can be run again after a failure. What is already published is left alone.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const shell = process.platform === 'win32'
const npm = (args, options = {}) => execFileSync('npm', args, { encoding: 'utf8', shell, ...options })
const quiet = (args) => { try { return npm(args, { stdio: ['ignore', 'pipe', 'pipe'] }).trim() } catch { return '' } }
const stop = (message) => { console.error(message); process.exit(1) }

const where = process.argv[2] ?? ''
const open = where === 'public'
if (!open && !/^@[a-z0-9][a-z0-9._-]*$/.test(where)) stop('Say who may install it:\n  node publish.mjs public       everyone\n  node publish.mjs @my-team     only members of the npm organization my-team')
const base = open ? 'rowlight' : `${where}/rowlight`

const files = readdirSync(here).map((file) => ({ file, match: /^rowlight(?:-((?:darwin|win32|linux)-(?:x64|arm64)))?-(\d+\.\d+\.\d+)\.tgz$/.exec(file) })).filter((f) => f.match)
const versions = [...new Set(files.map((f) => f.match[2]))]
if (versions.length !== 1) stop(versions.length ? `There are several versions here: ${versions.join(', ')}. Keep the files of one.` : 'There are no Rowlight .tgz files in this folder.')
const [version] = versions
const launcher = files.find((f) => !f.match[1])
const apps = files.filter((f) => f.match[1])
if (!launcher || !apps.length) stop(`This needs rowlight-${version}.tgz and at least one app, such as rowlight-darwin-arm64-${version}.tgz.`)

// GitHub Actions has no user. npm recognizes the workflow itself while it publishes.
const trusted = process.env.ACTIONS_ID_TOKEN_REQUEST_URL && !process.env.NPM_TOKEN
const user = trusted ? 'this GitHub workflow' : quiet(['whoami'])
if (!user) stop(process.env.NPM_TOKEN ? 'npm does not accept the token in NPM_TOKEN. Make a new one and replace the secret.' : 'You are not signed in to npm. Run this first:\n  npm login')
// A workflow that npm recognizes by itself has no user name, so there the scope comes from APP_SCOPE.
const scope = open ? process.env.APP_SCOPE || (trusted ? '' : `@${user}`) : where
if (!/^@[a-z0-9][a-z0-9._-]*$/.test(scope)) stop('Set APP_SCOPE to the npm user or organization that has the app packages, such as @my-name.')
const appName = (system) => `${scope}/rowlight-${system}`
console.log(`Publishing ${base} ${version} as ${user}, for ${open ? 'everyone' : `members of ${where}`}: ${apps.map((a) => a.match[1]).join(', ')}\n`)

const work = mkdtempSync(join(tmpdir(), 'rowlight-publish-'))
try {
  // The small package comes last, because it points at the others.
  for (const { file, match } of [...apps, launcher]) {
    const system = match[1]
    const name = system ? appName(system) : base
    if (quiet(['view', `${name}@${version}`, 'version']) === version) { console.log(`${name} is already there`); continue }
    const folder = join(work, system ?? 'launcher')
    mkdirSync(folder)
    execFileSync('tar', ['-xzf', join(here, file), '-C', folder])
    const from = join(folder, 'package')
    const { private: _private, ...details } = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8'))
    details.name = name
    // npm compares this with the repository that the workflow runs in.
    if (process.env.GITHUB_REPOSITORY) details.repository = { type: 'git', url: `git+https://github.com/${process.env.GITHUB_REPOSITORY}.git` }
    if (!system) {
      details.optionalDependencies = Object.fromEntries(apps.map((a) => [appName(a.match[1]), version]))
      const readme = join(from, 'README.md')
      if (existsSync(readme)) writeFileSync(readme, readFileSync(readme, 'utf8').replaceAll('npx rowlight@', `npx ${base}@`))
    }
    writeFileSync(join(from, 'package.json'), `${JSON.stringify(details, null, 2)}\n`)
    console.log(`\n${name}`)
    npm(['publish', '--access', open ? 'public' : 'restricted', '--loglevel', 'warn'], { cwd: from, stdio: 'inherit' })
    rmSync(folder, { recursive: true, force: true })
  }
  console.log(`\nDone. Install or update it with:\n  npx ${base}@latest`)
} catch {
  console.error('\nnpm did not accept that. Its reason is above. When it is fixed, run this again, and it goes on where it stopped.')
  process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
