import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let root: string
const LAUNCHER = join(import.meta.dirname, '../../npm/rowlight.mjs')
const system = (): string => join(root, 'mac', 'Applications')
const own = (): string => join(root, 'mac', homedir(), 'Applications')
const version = (folder: string): string => /<string>([\d.]+)</.exec(readFileSync(join(folder, 'Rowlight.app/Contents/Info.plist'), 'utf8'))![1]!

function app(folder: string, v: string, id = 'com.dbclient.desktop'): void {
  const contents = join(folder, 'Rowlight.app/Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  writeFileSync(join(contents, 'Info.plist'), `<key>CFBundleIdentifier</key>\n<string>${id}</string>\n<key>CFBundleShortVersionString</key>\n<string>${v}</string>`)
}
const fake = (name: string, script: string): void => writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
const launch = (...args: string[]) => launchOn('darwin', 'arm64', ...args)
const launchOn = (platform: string, arch: string, ...args: string[]) => {
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,Object.defineProperty(process,'platform',{value:'${platform}'});Object.defineProperty(process,'arch',{value:'${arch}'})`, join(root, 'package/rowlight.mjs'), ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env['PATH']}`, ROWLIGHT_TEST_ROOT: join(root, 'mac'), XDG_DATA_HOME: join(root, 'da ta'), LOCALAPPDATA: join(root, 'local') },
  })
  return { code: r.status, text: r.stdout + r.stderr, opened: existsSync(join(root, 'opened')) ? readFileSync(join(root, 'opened'), 'utf8').trim() : null }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'npx-'))
  for (const f of ['bin', 'package', 'mac', 'source']) mkdirSync(join(root, f))
  app(join(root, 'source'), '2.10.0')
  execFileSync('ln', ['-s', 'Info.plist', join(root, 'source/Rowlight.app/Contents/link')])
  execFileSync('tar', ['-C', join(root, 'source'), '-cJf', join(root, 'package/app.tar.xz'), 'Rowlight.app'])
  writeFileSync(join(root, 'package/package.json'), '{"name":"rowlight","version":"2.10.0","type":"module"}')
  writeFileSync(join(root, 'package/rowlight.mjs'), readFileSync(LAUNCHER))
  fake('sysctl', 'echo 1')
  fake('codesign', 'exit 0')
  fake('ps', 'exit 0')
  fake('open', `echo "$1" > ${join(root, 'opened')}`)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('installs into the home folder, and only opens the next time', () => {
  const first = launch()
  expect(first).toMatchObject({ code: 0, opened: join(own(), 'Rowlight.app') })
  expect(first.text).toMatch(/Installing Rowlight 2\.10\.0/)
  expect(readlinkSync(join(own(), 'Rowlight.app/Contents/link'))).toBe('Info.plist')
  expect(readdirSync(own())).toEqual(['Rowlight.app'])
  expect(launch().text).toMatch(/already installed/)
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
  const binary = join(system(), 'Rowlight.app/Contents/MacOS/Rowlight')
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
  expect(readdirSync(own())).toEqual(['Rowlight.app'])
  fake('codesign', 'exit 0')
  app(own(), '1.0.0', 'com.other.app')
  expect(launch()).toMatchObject({ code: 1, text: expect.stringMatching(/something else/) })
  expect(version(own())).toBe('1.0.0')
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
  const own = join(root, 'package/node_modules/@owner', `rowlight-${system}`)
  const optionalDependencies = { '@owner/rowlight-other-x64': '2.10.0', [`@owner/rowlight-${system}`]: '2.10.0' }
  writeFileSync(join(root, 'package/package.json'), JSON.stringify({ name: 'rowlight', version: '2.10.0', type: 'module', optionalDependencies }))
  mkdirSync(join(own, 'app'), { recursive: true })
  writeFileSync(join(own, 'package.json'), '{}')
  writeFileSync(join(own, 'app', binary), `#!/bin/sh\necho "$0" > '${join(root, 'opened')}'\n`, { mode: 0o755 })
  writeFileSync(join(own, 'app/rowlight.json'), '{"id":"com.dbclient.desktop","version":"2.10.0"}')
}

it('installs on Linux, with an entry in the menu', async () => {
  split('linux-x64', 'rowlight')
  const place = join(root, 'da ta/rowlight')
  expect(launchOn('linux', 'x64')).toMatchObject({ code: 0 })
  await expect.poll(() => existsSync(join(root, 'opened')) && readFileSync(join(root, 'opened'), 'utf8').trim()).toBe(join(place, 'rowlight'))
  expect(readFileSync(join(root, 'da ta/applications/rowlight.desktop'), 'utf8')).toContain(`Exec="${place}/rowlight"\n`)
  writeFileSync(join(place, 'rowlight.json'), '{"id":"com.dbclient.desktop","version":"2.9.0"}')
  fake('ps', `echo "${join(place, 'rowlight')} --type=gpu-process"`)
  expect(launchOn('linux', 'x64')).toMatchObject({ code: 1, text: expect.stringMatching(/Quit it/) })
  fake('ps', 'exit 0')
  expect(launchOn('linux', 'x64', '--no-open').text).toMatch(/Updating Rowlight from 2\.9\.0 to 2\.10\.0/)
  expect(launchOn('linux', 'arm64')).toMatchObject({ code: 1, text: expect.stringMatching(/linux, arm64/) })
})

it('explains the permission that Ubuntu wants, once', () => {
  split('linux-x64', 'rowlight')
  mkdirSync(join(root, 'mac/proc/sys/kernel'), { recursive: true })
  writeFileSync(join(root, 'mac/proc/sys/kernel/apparmor_restrict_unprivileged_userns'), '1\n')
  const asked = launchOn('linux', 'x64')
  expect(asked).toMatchObject({ code: 1, text: expect.stringMatching(/apparmor_parser/) })
  mkdirSync(join(root, 'mac/etc/apparmor.d'), { recursive: true })
  writeFileSync(join(root, 'mac/etc/apparmor.d/rowlight'), asked.text)
  expect(launchOn('linux', 'x64').code).toBe(0)
})

it('installs on Windows, and waits for every copy to close', () => {
  split('win32-x64', 'Rowlight.exe')
  const place = join(root, 'local/Programs/Rowlight')
  fake('tasklist', 'echo "INFO: No tasks are running which match the specified criteria."')
  fake('powershell', `echo "$4" > ${join(root, 'shortcut')}`)
  expect(launchOn('win32', 'x64', '--no-open')).toMatchObject({ code: 0 })
  expect(readFileSync(join(root, 'shortcut'), 'utf8')).toContain(`TargetPath = '${place}/Rowlight.exe'`)
  writeFileSync(join(place, 'rowlight.json'), '{"id":"com.dbclient.desktop","version":"2.9.0"}')
  fake('tasklist', `echo '"Rowlight.exe","4321","Console","1","90,000 K"'`)
  expect(launchOn('win32', 'x64')).toMatchObject({ code: 1, text: expect.stringMatching(/an AI tool is using it/) })
})
