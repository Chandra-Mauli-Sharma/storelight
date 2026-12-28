// Installs the packed app for this computer the way npx does, opens it and uses it once.
//   node npm/check.mjs <folder with the .tgz files> [screenshot.png]
//   node npm/check.mjs --installed <program> [screenshot.png]      only opens one that an installer put there
// It installs for real, so it is meant for a build machine. It stops if Storelight is already there.
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'

const { platform, arch, env } = process
const args = process.argv.slice(2)
const installed = args[0] === '--installed' ? args.splice(0, 2)[1] : ''
const [folder, screenshot] = installed ? ['', args[0]] : [args[0] ?? '.', args[1]]
const file = !installed && readdirSync(folder).find((f) => f.startsWith(`storelight-${platform}-${arch}-`))
if (!file && !installed) throw new Error(`There is no package for ${platform}-${arch} in ${folder}`)

const [place, program] = {
  darwin: [join(homedir(), 'Applications', 'Storelight.app'), 'Contents/MacOS/Storelight'],
  win32: [join(env.LOCALAPPDATA ?? '', 'Programs', 'Storelight'), 'Storelight.exe'],
  linux: [join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'storelight'), 'storelight'],
}[platform]
if (!installed && existsSync(place)) throw new Error(`${place} is already there`)

const work = mkdtempSync(join(tmpdir(), 'storelight-check-'))
const install = () => execFileSync('npx', ['--yes', `--package=${resolve(folder, file)}`, `storelight-${platform}-${arch}`, '--no-open'], { cwd: work, encoding: 'utf8', shell: platform === 'win32' })
if (!installed) console.log(install().trim())
if (!installed && !install().includes('already installed')) throw new Error('The second run did not see the installed app')

const app = spawn(installed || join(place, program), ['--remote-debugging-port=9444', ...(platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : [])], { stdio: 'inherit' })
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
async function until(what, attempt) {
  const end = Date.now() + 60_000
  for (;;) {
    const result = await attempt().catch(() => undefined)
    if (result) return result
    if (Date.now() > end) throw new Error(`Waited a minute for ${what}`)
    await wait(250)
  }
}

try {
  const browser = await until('the app to start', () => chromium.connectOverCDP('http://127.0.0.1:9444'))
  const page = await until('the main window', async () => browser.contexts()[0].pages().find((p) => p.url().endsWith('index.html')))
  page.setDefaultTimeout(20_000)
  try {
    const database = join(work, 'check.sqlite')
    writeFileSync(database, '')
    await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
    const dialog = page.getByRole('dialog', { name: 'New connection' })
    await dialog.getByRole('radio', { name: 'SQLite', exact: true }).click()
    await dialog.getByLabel('Database file').fill(database)
    await dialog.getByRole('button', { name: 'Save and connect' }).click()
    await page.getByRole('treeitem', { name: 'main', exact: true }).last().waitFor()
    // DuckDB is compiled for each system, so this shows that the right one came along.
    copyFileSync(join(import.meta.dirname, 'check.duckdb'), join(work, 'check.duckdb'))
    await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
    await dialog.getByRole('radio', { name: 'DuckDB', exact: true }).click()
    await dialog.getByLabel('Database file').fill(join(work, 'check.duckdb'))
    await dialog.getByRole('button', { name: 'Save and connect' }).click()
    await page.getByRole('treeitem', { name: /^pets/ }).last().click()
    await page.getByRole('gridcell', { name: 'Rex' }).waitFor()
    // Encrypted SQLite files need a part of their own for each system too.
    copyFileSync(join(import.meta.dirname, '../tests/fixtures/sqlcipher4.db'), join(work, 'locked.db'))
    await page.getByRole('navigation').getByRole('button', { name: 'New connection' }).click()
    await dialog.getByRole('radio', { name: 'SQLite', exact: true }).click()
    await dialog.getByLabel('Database file').fill(join(work, 'locked.db'))
    await dialog.getByLabel(/^Password/).first().fill("it's blue")
    await dialog.getByLabel(/^Save password/).uncheck()
    await dialog.getByRole('button', { name: 'Save and connect' }).click()
    await page.getByRole('treeitem', { name: /^pets/ }).nth(1).click()
    await page.getByRole('gridcell', { name: 'Mia' }).waitFor()
    console.log(`${await page.title()} opened all three kinds of file on ${platform}-${arch}`)
  } finally {
    if (screenshot) await page.screenshot({ path: screenshot })
  }
} finally {
  app.kill()
}
process.exit()
