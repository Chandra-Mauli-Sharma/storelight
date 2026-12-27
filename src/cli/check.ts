/**
 * `storelight check <files>`: looks over changes to a database, such as migration files, in a terminal or
 * in a pull request. It needs no database and not the app, so it starts at once.
 */
import { appendFileSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { changeReport, checkChange, CHANGE_ENGINES, guessEngine, type ChangeEngine, type CheckedFile } from '../shared/changeCheck'

export const CHECK_HELP = `Look over changes to a database before they run: what loses data, what stops an app that is running,
and what holds a table up. It reads the files only, and needs no database.

  storelight check <files or folders>      the .sql files given, and those in the folders

  --engine <kind>     ${CHANGE_ENGINES.join(', ')}. Without it, a guess from each file
  --strict            fail on warnings too, not only on what loses data or stops the app
  --json              the findings as JSON
  --report <file>     also write what was found to a file, as Markdown
  --github            mark the lines in a pull request of GitHub, and write the summary of the job

Put  -- storelight: allow <rule>  above a statement that is meant as it is.
It ends with 1 when something has to be looked at, and with 2 when it could not read a file.
`

function sqlFiles(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path]
  return readdirSync(path, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' || e.name.startsWith('.') ? [] : sqlFiles(join(path, e.name))) : e.name.toLowerCase().endsWith('.sql') ? [join(path, e.name)] : [])).sort()
}

/** GitHub reads these out of the output of a job. */
const escaped = (text: string): string => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
const property = (text: string): string => escaped(text).replaceAll(':', '%3A').replaceAll(',', '%2C')

export function runCheck(args: string[], out: (text: string) => void = (t) => void process.stdout.write(t)): number {
  const paths: string[] = []
  let engine: ChangeEngine | null = null
  let report = ''
  const flags = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === '--engine') {
      const given = args[++i] ?? ''
      const known = ({ postgresql: 'postgres', mariadb: 'mysql', sqlserver: 'mssql' } as Record<string, string>)[given.toLowerCase()] ?? given.toLowerCase()
      if (!(CHANGE_ENGINES as readonly string[]).includes(known)) { process.stderr.write(`--engine takes one of ${CHANGE_ENGINES.join(', ')}.\n`); return 2 }
      engine = known as ChangeEngine
    } else if (a === '--report') report = args[++i] ?? ''
    else if (a === '--help' || a === '-h') { out(CHECK_HELP); return 0 } else if (a.startsWith('--')) flags.add(a)
    else paths.push(a)
  }
  const unknown = [...flags].find((f) => !['--strict', '--json', '--github'].includes(f))
  if (unknown) { process.stderr.write(`${unknown} is not known here. Try: storelight check --help\n`); return 2 }
  if (!paths.length) { out(CHECK_HELP); return 2 }

  const files: CheckedFile[] = []
  try {
    for (const path of paths.flatMap(sqlFiles)) {
      const text = readFileSync(path, 'utf8')
      const kind = engine ?? guessEngine(text)
      files.push({ path: relative(process.cwd(), path).replaceAll('\\', '/') || path, engine: kind, findings: checkChange(text, kind) })
    }
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    return 2
  }
  const all = files.flatMap((f) => f.findings)
  const text = changeReport(files)
  if (report) writeFileSync(report, text)
  if (flags.has('--json')) out(`${JSON.stringify(files, null, 2)}\n`)
  else if (flags.has('--github')) {
    for (const f of files) for (const x of f.findings) out(`::${x.level === 'stop' ? 'error' : 'warning'} file=${property(f.path)},line=${x.line},title=${property(x.title)}::${escaped(`${x.why}${x.better ? ` Safer: ${x.better}` : ''} To allow it: -- storelight: allow ${x.rule}`)}\n`)
    const summary = process.env['GITHUB_STEP_SUMMARY']
    if (summary) appendFileSync(summary, text)
    out(`${all.length ? `${all.length} to look at` : 'Nothing to worry about'} in ${files.length} ${files.length === 1 ? 'file' : 'files'}.\n`)
  } else {
    for (const f of files) for (const x of f.findings) out(`${f.path}:${x.line}  ${x.level === 'stop' ? 'STOP' : 'warn'}  ${x.title}. ${x.why}${x.better ? `\n    Safer: ${x.better}` : ''}\n    To allow it: -- storelight: allow ${x.rule}\n`)
    out(`${all.length ? `${all.length} to look at` : 'Nothing to worry about'} in ${files.length} ${files.length === 1 ? 'file' : 'files'}.\n`)
  }
  return all.some((x) => x.level === 'stop' || flags.has('--strict')) ? 1 : 0
}
