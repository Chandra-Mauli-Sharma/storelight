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
const launch = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['--import', `data:text/javascript,Object.defineProperty(process,'platform',{value:'darwin'})`, join(root, 'package/rowlight.mjs'), ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env['PATH']}`, ROWLIGHT_TEST_ROOT: join(root, 'mac') },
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
  expect(launch()).toMatchObject({ code: 1, text: expect.stringMatching(/another app/) })
  expect(version(own())).toBe('1.0.0')
})

it('says which computers it is for', () => {
  fake('sysctl', 'echo 0')
  expect(launch()).toMatchObject({ code: 1, text: expect.stringMatching(/Apple silicon/) })
  expect(launch('--nope').text).toMatch(/no option --nope/)
})
