import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { runCheck } from '../../src/cli/check'

const folder = mkdtempSync(join(tmpdir(), 'storelight-check-'))
mkdirSync(join(folder, 'db', 'later'), { recursive: true })
writeFileSync(join(folder, 'db', '001.sql'), 'CREATE TABLE a (id int);\nALTER TABLE orders DROP COLUMN note;\n')
writeFileSync(join(folder, 'db', 'later', '002.SQL'), 'CREATE INDEX i ON `orders` (x);\nALTER TABLE `orders` MODIFY x bigint;\n')
writeFileSync(join(folder, 'db', 'notes.txt'), 'DROP TABLE a;')
afterAll(() => rmSync(folder, { recursive: true, force: true }))
const run = (...args: string[]): { code: number; text: string } => { let text = ''; const code = runCheck(args, (t) => { text += t }); return { code, text } }

it('reads the .sql files of a folder, and ends with 1 when data can be lost', () => {
  const { code, text } = run(join(folder, 'db'))
  expect(code).toBe(1)
  expect(text).toMatch(/001\.sql:2 {2}STOP {2}Drops the column orders\.note\./)
  expect(text).toMatch(/002\.SQL:2 {2}warn {2}Changes the type of orders\.x\./)
  expect(text).toContain('2 to look at in 2 files.')
  expect(text).not.toContain('notes.txt')
})
it('lets warnings pass unless it is strict', () => {
  expect(run(join(folder, 'db', 'later')).code).toBe(0)
  expect(run(join(folder, 'db', 'later'), '--strict').code).toBe(1)
  // Other names for the same kind are taken too.
  expect(run(join(folder, 'db', 'later'), '--engine', 'MariaDB').text).toContain('1 to look at in 1 file.')
  expect(run(join(folder, 'db', 'later'), '--engine', 'db2').code).toBe(2)
})
it('marks the lines for GitHub, and writes the report', () => {
  const report = join(folder, 'report.md')
  process.env['GITHUB_STEP_SUMMARY'] = join(folder, 'summary.md')
  const { text } = run(join(folder, 'db', '001.sql'), '--github', '--report', report)
  delete process.env['GITHUB_STEP_SUMMARY']
  expect(text).toMatch(/^::error file=.*001\.sql,line=2,title=Drops the column orders\.note::Its values are gone for good/)
  expect(readFileSync(report, 'utf8')).toContain('- ⛔ **Line 2: Drops the column orders.note.**')
  expect(readFileSync(join(folder, 'summary.md'), 'utf8')).toBe(readFileSync(report, 'utf8'))
  expect(JSON.parse(run(join(folder, 'db', '001.sql'), '--json').text)[0].findings[0]).toMatchObject({ line: 2, level: 'stop', rule: 'drop-column' })
})
it('ends with 2 for what it cannot read or does not know', () => {
  expect(run(join(folder, 'nothing')).code).toBe(2)
  expect(run('--loud', folder).code).toBe(2)
  expect(run().code).toBe(2)
})

it('names the GitHub Action by the version that is being released', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = join(import.meta.dirname, '../..')
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
  for (const file of ['README.md', 'docs/CHECK.md']) expect(readFileSync(join(root, file), 'utf8'), file).toContain(`uses: Chandra-Mauli-Sharma/storelight@v${version}\n`)
})
