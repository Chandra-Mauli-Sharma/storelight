/**
 * Looks over a change to a database, such as a migration file, before anyone runs it: what loses data,
 * what stops an app that is running, and what holds a table up for long. It reads the statements only,
 * and knows nothing of the database, so it says "can" where only the database knows.
 */
import { splitStatements, tokenize, type Token } from './sql'
import type { Engine } from './types'

export type ChangeLevel = 'stop' | 'warn'
export interface ChangeFinding {
  /** The line of the file, from 1. */
  line: number
  level: ChangeLevel
  /** A short name, which `-- storelight: allow <rule>` takes. */
  rule: string
  title: string
  why: string
  /** What is usually done in its place. */
  better?: string
}

/** The kinds of database whose migrations are read. Others are read as PostgreSQL, which is closest to the standard. */
export const CHANGE_ENGINES = ['postgres', 'mysql', 'mssql', 'oracle', 'sqlite'] as const
export type ChangeEngine = (typeof CHANGE_ENGINES)[number]

/** Takes a guess from the words that only one kind of database has. */
export function guessEngine(sql: string): ChangeEngine {
  if (/`\w+`|\bAUTO_INCREMENT\b|\bENGINE\s*=\s*InnoDB\b|\bUNSIGNED\b/i.test(sql)) return 'mysql'
  if (/^\s*GO\s*$/im.test(sql) || /\[dbo\]|\bNVARCHAR\b|\bIDENTITY\s*\(/i.test(sql)) return 'mssql'
  if (/\bVARCHAR2\b|\bNUMBER\s*\(/i.test(sql)) return 'oracle'
  if (/\bAUTOINCREMENT\b|\bPRAGMA\b/i.test(sql)) return 'sqlite'
  return 'postgres'
}

const upper = (t: Token | undefined): string => (t?.kind === 'word' ? t.text.toUpperCase() : '')
const nameOf = (t: Token | undefined): string => (t ? t.text.replace(/^[`"[]|[`"\]]$/g, '') : '')

/** The name that follows, with its schema taken off, and the place after it. */
function readName(tokens: Token[], at: number): { name: string; next: number } {
  let i = at
  while (['IF', 'NOT', 'EXISTS', 'ONLY', 'CONCURRENTLY'].includes(upper(tokens[i]))) i++
  let name = nameOf(tokens[i])
  while (tokens[i + 1]?.text === '.' && tokens[i + 2]) { i += 2; name = nameOf(tokens[i]) }
  return { name, next: i + 1 }
}

/** What ALTER TABLE … DROP takes that is not a column. */
const DROPPED_OTHERS = new Set(['CONSTRAINT', 'INDEX', 'PRIMARY', 'FOREIGN', 'DEFAULT', 'NOT', 'KEY', 'CHECK', 'PARTITION', 'EXPRESSION', 'IDENTITY', 'UNIQUE', '('])

/** Splits what follows ALTER TABLE name into its parts, at the commas outside brackets. */
function parts(tokens: Token[], from: number): Token[][] {
  const out: Token[][] = [[]]
  const depth = tokens[from]?.depth ?? 0
  for (const t of tokens.slice(from)) {
    if (t.text === ',' && t.depth === depth) out.push([])
    else if (t.text !== ';') out.at(-1)!.push(t)
  }
  return out.filter((p) => p.length)
}

export function checkChange(script: string, engine: ChangeEngine): ChangeFinding[] {
  const out: (ChangeFinding & { top: number })[] = []
  const lineOf = (offset: number): number => script.slice(0, offset).split('\n').length
  // A table that the same file makes is empty, so nothing in it can be lost or held up.
  const fresh = new Set<string>()
  for (const statement of splitStatements(script, engine as Engine)) {
    const tokens = tokenize(statement.sql, engine as Engine).filter((t) => (t.kind as string) !== 'comment')
    if (!tokens.length) continue
    const words = tokens.map(upper)
    const at = (t: Token | undefined): number => lineOf(statement.start + (t?.start ?? 0))
    const add = (level: ChangeLevel, rule: string, token: Token | undefined, title: string, why: string, better?: string): void => void out.push({ top: at(tokens[0]), line: at(token ?? tokens[0]), level, rule, title, why, ...(better ? { better } : {}) })
    const [first, second] = words

    if (first === 'CREATE' && (second === 'TABLE' || (words[2] === 'TABLE' && /^(?:TEMP|TEMPORARY|UNLOGGED|GLOBAL|LOCAL)$/.test(second ?? '')))) {
      fresh.add(readName(tokens, words.indexOf('TABLE') + 1).name.toLowerCase())
      continue
    }
    if (first === 'DROP' && second === 'TABLE') {
      const { name } = readName(tokens, 2)
      if (!fresh.has(name.toLowerCase())) add('stop', 'drop-table', tokens[0], `Drops the table ${name}`, 'Its rows are gone for good, and an app that still reads it fails from that moment.', 'Rename it first and drop it in a later change, once nothing has missed it.')
      continue
    }
    if (first === 'DROP' && (second === 'DATABASE' || second === 'SCHEMA')) {
      add('stop', 'drop-database', tokens[0], `Drops the ${second.toLowerCase()} ${readName(tokens, 2).name}`, 'Everything in it is gone for good.')
      continue
    }
    if (first === 'TRUNCATE') {
      const { name } = readName(tokens, second === 'TABLE' ? 2 : 1)
      if (!fresh.has(name.toLowerCase())) add('stop', 'truncate', tokens[0], `Empties the table ${name}`, 'Every row is gone, and in most databases this cannot be taken back.')
      continue
    }
    if ((first === 'DELETE' || first === 'UPDATE') && !words.includes('WHERE')) {
      const { name } = readName(tokens, first === 'DELETE' ? (second === 'FROM' ? 2 : 1) : 1)
      if (!fresh.has(name.toLowerCase())) add('stop', 'no-where', tokens[0], first === 'DELETE' ? `Deletes every row of ${name}` : `Changes every row of ${name}`, 'There is no WHERE. On a large table this also holds every row for as long as it runs.', 'If every row is meant, say so with a comment: -- storelight: allow no-where')
      continue
    }
    if (first === 'RENAME' && second === 'TABLE') {
      add('warn', 'rename', tokens[0], `Renames the table ${readName(tokens, 2).name}`, 'An app that runs during the change still uses the old name, and fails until it is released again.', 'Make a view with the old name, or release the app in two steps.')
      continue
    }
    if (first === 'EXEC' || first === 'EXECUTE') {
      if (/^sp_rename$/i.test(nameOf(tokens[1])) || /sp_rename$/i.test(nameOf(tokens[3]))) add('warn', 'rename', tokens[0], 'Renames something', 'An app that runs during the change still uses the old name, and fails until it is released again.')
      continue
    }
    if (first === 'CREATE' && words.slice(1, 4).includes('INDEX')) {
      const unique = words[1] === 'UNIQUE'
      const on = words.indexOf('ON')
      const { name } = readName(tokens, on + 1)
      if (fresh.has(name.toLowerCase())) continue
      if (engine === 'postgres' && !words.includes('CONCURRENTLY')) add('warn', 'index-locks', tokens[0], `Nothing can be written to ${name} while this index is built`, 'On a large table that can take minutes, and every INSERT and UPDATE waits.', 'CREATE INDEX CONCURRENTLY, outside a transaction.')
      if (engine === 'mssql' && !/ONLINE\s*=\s*ON/i.test(statement.sql)) add('warn', 'index-locks', tokens[0], `Writes to ${name} wait while this index is built`, 'On a large table that can take minutes.', 'WITH (ONLINE = ON), where the edition has it.')
      if (unique) add('warn', 'unique', tokens[0], `Fails if ${name} already holds the same value twice`, 'A unique index cannot be made over rows that are alike.', 'Look for them first with GROUP BY … HAVING COUNT(*) > 1.')
      continue
    }
    if (first !== 'ALTER' || second !== 'TABLE') continue

    const { name: table, next } = readName(tokens, 2)
    if (fresh.has(table.toLowerCase())) continue
    for (const part of parts(tokens, next)) {
      const w = part.map(upper)
      const column = (i: number): string => { let n = i; while (['COLUMN', 'IF', 'NOT', 'EXISTS', 'CONSTRAINT'].includes(w[n] ?? '')) n++; return nameOf(part[n]) }
      const text = w.join(' ')
      // MySQL, PostgreSQL and Oracle also take DROP with the name alone.
      if (w[0] === 'DROP' && part[1] && (w[1] === 'COLUMN' || (engine !== 'mssql' && !DROPPED_OTHERS.has(w[1] ?? '')))) {
        add('stop', 'drop-column', part[0], `Drops the column ${table}.${column(1)}`, 'Its values are gone for good, and an app that still reads or writes it fails from that moment.', 'Stop using it in the app first, and drop it in a later change.')
      } else if (w[0] === 'RENAME') {
        const what = w[1] === 'TO' ? `the table ${table}` : w[1] === 'CONSTRAINT' || w[1] === 'INDEX' || w[1] === 'KEY' ? '' : `the column ${table}.${column(1)}`
        if (what) add('warn', 'rename', part[0], `Renames ${what}`, 'An app that runs during the change still uses the old name, and fails until it is released again.', 'Add the new one, copy the values, and drop the old one in a later change.')
      } else if (w[0] === 'ADD' && w[1] !== 'CONSTRAINT' && !['PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'INDEX', 'KEY', 'FULLTEXT', 'SPATIAL', 'PARTITION'].includes(w[1] ?? '')) {
        const required = /\bNOT NULL\b/.test(text)
        const filled = /\b(?:DEFAULT|GENERATED|IDENTITY|AUTO_INCREMENT|AS|SERIAL|BIGSERIAL|SMALLSERIAL)\b/.test(text)
        if (required && !filled) add('stop', 'required-column', part[0], `Adds ${table}.${column(1)} as NOT NULL without a default`, engine === 'mysql' ? 'Rows that are there get an empty value or zero, which is rarely what is meant, and an app that does not know the column yet cannot add rows in strict mode.' : 'It fails if the table has rows, and an app that does not know the column yet cannot add rows.', 'Give it a DEFAULT, or add it as NULL, fill it, and make it NOT NULL in a later change.')
        if (engine === 'postgres' && /\bREFERENCES\b/.test(text)) add('warn', 'key-checks', part[0], `Checks every row of ${table} while both tables are held`, 'A column with REFERENCES is checked at once, and nothing can be written to either table for that long.', 'Add the column first, then the key with NOT VALID, and VALIDATE CONSTRAINT after it.')
      } else if (w[0] === 'ADD' && /\b(?:FOREIGN KEY|CHECK)\b/.test(text) && engine === 'postgres' && !/\bNOT VALID\b/.test(text)) {
        add('warn', 'key-checks', part[0], `Checks every row of ${table} while it is held`, 'Nothing can be written to it for that long.', 'Add it with NOT VALID, and VALIDATE CONSTRAINT after it, which lets writes go on.')
      } else if (w[0] === 'ADD' && /\b(?:UNIQUE|PRIMARY KEY)\b/.test(text)) {
        add('warn', 'unique', part[0], `Fails if ${table} already holds the same value twice`, 'A unique key cannot be made over rows that are alike.', 'Look for them first with GROUP BY … HAVING COUNT(*) > 1.')
      } else if ((w[0] === 'ALTER' && (/\b(?:SET DATA )?TYPE\b/.test(text) || (engine === 'mssql' && w[1] === 'COLUMN' && part.length > 3))) || w[0] === 'MODIFY' || w[0] === 'CHANGE') {
        const named = column(1)
        add('warn', 'change-type', part[0], `Changes the type of ${table}.${named}`, 'Values that do not fit are cut or refused, and most databases write the whole table again while nothing else can use it.', 'Add a column of the new type, copy the values in steps, and switch over in the app.')
        if (w[0] === 'CHANGE' && nameOf(part[w[1] === 'COLUMN' ? 3 : 2]).toLowerCase() !== named.toLowerCase()) add('warn', 'rename', part[0], `Renames the column ${table}.${named}`, 'An app that runs during the change still uses the old name, and fails until it is released again.')
      } else if (w[0] === 'ALTER' && /\bSET NOT NULL\b/.test(text)) {
        add('warn', 'required-column', part[0], `Fails if ${table}.${column(1)} has a row without a value`, engine === 'postgres' ? 'PostgreSQL also reads the whole table for it, while nothing can be written.' : 'Every row is looked at for it.', engine === 'postgres' ? 'Add CHECK (… IS NOT NULL) NOT VALID first, validate it, and then SET NOT NULL is quick.' : 'Fill the empty ones first.')
      }
    }
  }
  return allowed(out, script)
}

/** Takes out what a comment allows: `-- storelight: allow drop-table` on the line of a finding or in the comments right above its statement, or `allow all` anywhere. */
function allowed(found: (ChangeFinding & { top: number })[], script: string): ChangeFinding[] {
  const lines = script.split('\n')
  const said = lines.map((l) => /--\s*storelight:\s*allow[\s-]+([\w-]+(?:\s*,\s*[\w-]+)*)/i.exec(l)?.[1]?.toLowerCase().split(/\s*,\s*/) ?? [])
  if (said.some((s) => s.includes('all'))) return []
  return found.flatMap(({ top, ...f }) => {
    const near = [f.line - 1, top - 1]
    for (let n = top - 2; n >= 0 && /^\s*--/.test(lines[n]!); n--) near.push(n)
    return near.some((n) => said[n]?.includes(f.rule)) ? [] : [f]
  })
}

export interface CheckedFile { path: string; engine: ChangeEngine; findings: ChangeFinding[] }

/** For a pull request or a terminal: what was found, file by file. */
export function changeReport(files: CheckedFile[]): string {
  const all = files.flatMap((f) => f.findings)
  const stops = all.filter((f) => f.level === 'stop').length
  const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`
  const head = !all.length ? `Looked at ${count(files.length, 'file', 'files')} and found nothing to worry about.`
    : `${count(stops, 'change', 'changes')} can lose data or stop the app, and ${count(all.length - stops, 'other', 'others')} can hold a table up or fail on the data that is there.`
  const body = files.filter((f) => f.findings.length).flatMap((f) => [
    '', `### ${f.path}`, '',
    ...f.findings.map((x) => `- ${x.level === 'stop' ? '⛔' : '⚠️'} **Line ${x.line}: ${x.title}.** ${x.why}${x.better ? ` *Safer:* ${x.better}` : ''} \`${x.rule}\``),
  ])
  const foot = all.length ? ['', 'If a change is meant as it is, put `-- storelight: allow <rule>` on the line above it, with the name in grey at the end of its line. This check reads the files only, and has not seen the database.'] : []
  return ['## Storelight: database changes', '', head, ...body, ...foot, ''].join('\n')
}
