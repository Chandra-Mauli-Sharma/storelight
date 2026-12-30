import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let root: string
const LAUNCHER = join(import.meta.dirname, '../../npm/storelight.mjs')
const system = (): string => join(root, 'mac', 'Applications')
const own = (): string => join(root, 'mac', homedir(), 'Applications')
const version = (folder: string): string => /<string>([\d.]+)</.exec(readFileSync(join(folder, 'Storelight.app/Contents/Info.plist'), 'utf8'))![1]!

function app(folder: string, v: string, id = 'com.dbclient.desktop'): void {
  const contents = join(folder, 'Storelight.app/Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  writeFileSync(join(contents, 'Info.plist'), `<key>CFBundleIdentifier</key>\n<string>${id}</string>\n<key>CFBundleShortVersionString</key>\n<string>${v}</string>`)
}
const fake = (name: string, script: string): void => writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
const launch = (...args: string[]) => launchOn('darwin', 'arm64', ...args)
const launchOn = (platform: string, arch: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,Object.defineProperty(process,'platform',{value:'${platform}'});Object.defineProperty(process,'arch',{value:'${arch}'})`, join(root, 'package/storelight.mjs'), ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env['PATH']}`, STORELIGHT_TEST_ROOT: join(root, 'mac'), XDG_DATA_HOME: join(root, 'da ta'), LOCALAPPDATA: join(root, 'local') },
  })
  return { code: r.status, text: r.stdout + r.stderr, opened: existsSync(join(root, 'opened')) ? readFileSync(join(root, 'opened'), 'utf8').trim() : null }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'npx-'))
  for (const f of ['bin', 'package', 'mac', 'source']) mkdirSync(join(root, f))
  app(join(root, 'source'), '2.10.0')
  execFileSync('ln', ['-s', 'Info.plist', join(root, 'source/Storelight.app/Contents/link')])
  execFileSync('tar', ['-C', join(root, 'source'), '-cJf', join(root, 'package/app.tar.xz'), 'Storelight.app'])
  writeFileSync(join(root, 'package/package.json'), '{"name":"storelight","version":"2.10.0","type":"module"}')
  writeFileSync(join(root, 'package/storelight.mjs'), readFileSync(LAUNCHER))
  fake('sysctl', 'echo 1')
  fake('codesign', 'exit 0')
  fake('ps', 'exit 0')
  fake('open', `echo "$1" > ${join(root, 'opened')}`)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('installs into the home folder, and only opens the next time', () => {
  const first = launch()
  expect(first).toMatchObject({ code: 0, opened: join(own(), 'Storelight.app') })
  expect(first.text).toMatch(/Installing Storelight 2\.10\.0/)
  expect(first.text).toMatch(/From now on, open it from the Applications folder in your home folder, or with Spotlight/)
  expect(readlinkSync(join(own(), 'Storelight.app/Contents/link'))).toBe('Info.plist')
  expect(readdirSync(own())).toEqual(['Storelight.app'])
  const second = launch().text
  expect(second).toMatch(/already installed/)
  expect(second).not.toMatch(/From now on/)
})

it('updates an app where it is, and never goes back to an older one', () => {
  app(system(), '2.9.0')
  expect(launch('--no-open')).toMatchObject({ code: 0, opened: null })
  expect(version(system())).toBe('2.10.0')
  expect(existsSync(own())).toBe(false)
  app(system(), '3.0.0')
  expect(launch().text).toMatch(/3\.0\.0 is already installed/)
  expect(version(system())).toBe('3.0.0')
})

it('leaves an open app alone, but not for the helper of an AI tool', () => {
  app(system(), '2.9.0')
  const binary = join(system(), 'Storelight.app/Contents/MacOS/Storelight')
  fake('ps', `echo "${binary}"`)
  expect(launch()).toMatchObject({ code: 1, opened: null, text: expect.stringMatching(/Quit it/) })
  expect(version(system())).toBe('2.9.0')
  fake('ps', `echo "${binary} --mcp"`)
  expect(launch().code).toBe(0)
  expect(version(system())).toBe('2.10.0')
})

it('keeps the old app when the new one is damaged, and never replaces another app', () => {
  app(own(), '2.9.0')
  fake('codesign', 'echo "code object is not signed at all" >&2; exit 1')
  expect(launch()).toMatchObject({ code: 1, opened: null, text: expect.stringMatching(/not signed/) })
  expect(version(own())).toBe('2.9.0')
  expect(readdirSync(own())).toEqual(['Storelight.app'])
  fake('codesign', 'exit 0')
  app(own(), '1.0.0', 'com.other.app')
  expect(launch()).toMatchObject({ code: 1, text: expect.stringMatching(/something else/) })
  expect(version(own())).toBe('1.0.0')
})

it('starts the MCP server for an AI tool, and keeps its output clean', () => {
  split('linux-x64', 'storelight')
  const place = join(root, 'da ta/storelight')
  const program = join(root, 'package/node_modules/@owner/storelight-linux-x64/app/storelight')
  writeFileSync(program, '#!/bin/sh\necho "got $1"\ncat\nexit 3\n', { mode: 0o755 })
  const serve = () => spawnSync(process.execPath, ['--import', "data:text/javascript,Object.defineProperty(process,'platform',{value:'linux'});Object.defineProperty(process,'arch',{value:'x64'})", join(root, 'package/storelight.mjs'), '--mcp'], {
    encoding: 'utf8', input: '{"id":1}\n', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env['PATH']}`, XDG_DATA_HOME: join(root, 'da ta') },
  })
  expect(serve()).toMatchObject({ status: 3, stdout: 'got --mcp\n{"id":1}\n', stderr: expect.stringMatching(/Installing.*\n.*turn on MCP/) })
  // An older app that is there is used as it is, also while it is open.
  writeFileSync(join(place, 'storelight.json'), '{"id":"com.dbclient.desktop","version":"2.9.0"}')
  fake('ps', `echo "${join(place, 'storelight')}"`)
  expect(serve()).toMatchObject({ status: 3, stdout: 'got --mcp\n{"id":1}\n', stderr: '' })
  expect(readFileSync(join(place, 'storelight.json'), 'utf8')).toContain('2.9.0')
})

it('says which computers it is for', () => {
  expect(launchOn('darwin', 'x64')).toMatchObject({ code: 1, text: expect.stringMatching(/Install Node\.js for Apple silicon/) })
  fake('sysctl', 'echo 0')
  expect(launchOn('darwin', 'x64').code).toBe(0)
  expect(launchOn('freebsd', 'x64')).toMatchObject({ code: 1, text: expect.stringMatching(/no version for this computer/) })
  expect(launch('--nope').text).toMatch(/no option --nope/)
})

/** A small package that finds the app for this system next to it, as npm lays them out. The app has the scope of its owner. */
function split(system: string, binary: string): void {
  rmSync(join(root, 'package/app.tar.xz'))
  const own = join(root, 'package/node_modules/@owner', `storelight-${system}`)
  const optionalDependencies = { '@owner/storelight-other-x64': '2.10.0', [`@owner/storelight-${system}`]: '2.10.0' }
  writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name: 'storelight', version: '2.10.0', type: 'module', optionalDependencies }))
  mkdirSync(join(own, 'app'), { recursive: true })
  writeFileSync(join(own, 'package.json'), '{}')
  writeFileSync(join(own, 'app', binary), `#!/bin/sh\necho "$0" > '${join(root, 'opened')}'\n`, { mode: 0o755 })
  writeFileSync(join(own, 'app/storelight.json'), '{"id":"com.dbclient.desktop","version":"2.10.0"}')
}

it('installs on Linux, with an entry in the menu', async () => {
  split('linux-x64', 'storelight')
  const place = join(root, 'da ta/storelight')
  expect(launchOn('linux', 'x64')).toMatchObject({ code: 0 })
  await expect.poll(() => existsSync(join(root, 'opened')) && readFileSync(join(root, 'opened'), 'utf8').trim()).toBe(join(place, 'storelight'))
  expect(readFileSync(join(root, 'da ta/applications/storelight.desktop'), 'utf8')).toContain(`Exec="${place}/storelight"\n`)
  writeFileSync(join(place, 'storelight.json'), '{"id":"com.dbclient.desktop","version":"2.9.0"}')
  fake('ps', `echo "${join(place, 'storelight')} --type=gpu-process"`)
  expect(launchOn('linux', 'x64')).toMatchObject({ code: 1, text: expect.stringMatching(/Quit it/) })
  fake('ps', 'exit 0')
  expect(launchOn('linux', 'x64', '--no-open').text).toMatch(/Updating Storelight from 2\.9\.0 to 2\.10\.0/)
  expect(launchOn('linux', 'arm64')).toMatchObject({ code: 1, text: expect.stringMatching(/linux, arm64/) })
})

it('fetches the app again when npm lost it on the way, and says why when that fails too', () => {
  split('linux-x64', 'storelight')
  // Next to this package, where npm puts it.
  renameSync(join(root, 'package'), join(root, 'kept'))
  mkdirSync(join(root, 'node_modules'))
  renameSync(join(root, 'kept/node_modules/@owner'), join(root, 'away'))
  renameSync(join(root, 'kept'), join(root, 'node_modules/storelight'))
  const npm = join(root, 'npm-cli.js')
  const start = () => spawnSync(process.execPath, ['--import', "data:text/javascript,Object.defineProperty(process,'platform',{value:'linux'});Object.defineProperty(process,'arch',{value:'x64'})", join(root, 'node_modules/storelight/storelight.mjs'), '--no-open'], {
    encoding: 'utf8', env: { ...process.env, npm_execpath: join(root, 'npx-cli.js'), PATH: `${join(root, 'bin')}:${process.env['PATH']}`, XDG_DATA_HOME: join(root, 'da ta') },
  })
  writeFileSync(npm, 'console.log("no space left"); process.exit(1)')
  expect(start()).toMatchObject({ status: 1, stdout: '', stderr: expect.stringMatching(/no space left[^]*did not finish[^]*npx storelight@latest/) })
  writeFileSync(npm, `if (process.argv.at(-1) === '@owner/storelight-linux-x64@2.10.0') require('node:fs').renameSync(${JSON.stringify(join(root, 'away'))}, 'node_modules/@owner')`)
  expect(start().status).toBe(0)
  expect(existsSync(join(root, 'da ta/storelight/storelight'))).toBe(true)
})

it('takes the place of the app under its old name', () => {
  split('linux-x64', 'storelight')
  const old = join(root, 'da ta/rowlight')
  mkdirSync(old, { recursive: true })
  mkdirSync(join(root, 'da ta/applications'), { recursive: true })
  writeFileSync(join(root, 'da ta/applications/rowlight.desktop'), '')
  writeFileSync(join(old, 'rowlight.json'), '{"id":"com.dbclient.desktop","version":"1.21.0"}')
  fake('ps', `echo "${join(old, 'rowlight')}"`)
  expect(launchOn('linux', 'x64', '--no-open')).toMatchObject({ code: 1, text: expect.stringMatching(/called Storelight now/) })
  expect(existsSync(old)).toBe(true)
  fake('ps', 'exit 0')
  expect(launchOn('linux', 'x64', '--no-open').text).toMatch(/takes the place of Rowlight/)
  expect(existsSync(old) || existsSync(join(root, 'da ta/applications/rowlight.desktop'))).toBe(false)
  // Something else with that name is not touched.
  mkdirSync(old)
  expect(launchOn('linux', 'x64', '--no-open').text).not.toMatch(/Rowlight/)
  expect(existsSync(old)).toBe(true)
})

it('explains the permission that Ubuntu wants, once', () => {
  split('linux-x64', 'storelight')
  mkdirSync(join(root, 'mac/proc/sys/kernel'), { recursive: true })
  writeFileSync(join(root, 'mac/proc/sys/kernel/apparmor_restrict_unprivileged_userns'), '1\n')
  const asked = launchOn('linux', 'x64')
  expect(asked).toMatchObject({ code: 1, text: expect.stringMatching(/apparmor_parser/) })
  mkdirSync(join(root, 'mac/etc/apparmor.d'), { recursive: true })
  writeFileSync(join(root, 'mac/etc/apparmor.d/storelight'), asked.text)
  expect(launchOn('linux', 'x64').code).toBe(0)
})

it('installs on Windows, and waits for every copy to close', () => {
  split('win32-x64', 'Storelight.exe')
  const place = join(root, 'local/Programs/Storelight')
  fake('tasklist', 'echo "INFO: No tasks are running which match the specified criteria."')
  fake('powershell', `echo "$4" > ${join(root, 'shortcut')}`)
  expect(launchOn('win32', 'x64', '--no-open')).toMatchObject({ code: 0 })
  expect(readFileSync(join(root, 'shortcut'), 'utf8')).toContain(`TargetPath = '${place}/Storelight.exe'`)
  writeFileSync(join(place, 'storelight.json'), '{"id":"com.dbclient.desktop","version":"2.9.0"}')
  fake('tasklist', `echo '"Storelight.exe","4321","Console","1","90,000 K"'`)
  expect(launchOn('win32', 'x64')).toMatchObject({ code: 1, text: expect.stringMatching(/an AI tool is using it/) })
})
