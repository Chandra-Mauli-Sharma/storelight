import { literal } from './sql'
import type { Engine } from './types'

/** A query as an app wrote it into its log, made ready to run. */
export interface FromLog {
  /** What kind of log it was read as. */
  from: string
  /** The query with its values filled in. */
  sql: string
  /** How many values were filled in. */
  filled: number
  /** Places in the query for which the log had no value. */
  open: number
  /** What the database said, when the log has that too. */
  error?: string
}

type Value = string | number | boolean | null

const START = /\b(?:SELECT|INSERT|UPDATE|DELETE|WITH|MERGE|CALL|EXEC|REPLACE)\b/i

/** Reads a list such as `5, 'a b', NULL, true` or `[5, "a"]`, as Python, Ruby, JSON and JavaScript write them. */
export function readValues(text: string): Value[] {
  const out: Value[] = []
  let i = 0
  const body = text.trim().replace(/^[[(]/, '').replace(/[\])],?$/, '')
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i]!)) i++
    if (i >= body.length) break
    const quote = body[i]
    if (quote === '\'' || quote === '"') {
      let value = ''
      i++
      while (i < body.length) {
        if (body[i] === quote) { if (body[i + 1] !== quote) break; value += quote; i++ }
        else if (body[i] === '\\' && i + 1 < body.length) { const next = body[++i]!; value += next === 'n' ? '\n' : next === 't' ? '\t' : next }
        else value += body[i]
        i++
      }
      i++
      out.push(value)
      continue
    }
    let end = i
    let depth = 0
    while (end < body.length && (depth > 0 || body[end] !== ',')) { if ('([{'.includes(body[end]!)) depth++; if (')]}'.includes(body[end]!)) depth--; end++ }
    const word = body.slice(i, end).trim()
    i = end
    // Python writes Decimal('1.5') and datetime.date(2024, 1, 2), and u'text'.
    const wrapped = /^(?:Decimal|UUID|u|b)\(?'([^']*)'\)?$/.exec(word)
    const date = /^datetime\.(?:date|datetime)\((\d+), (\d+), (\d+)(?:, (\d+), (\d+)(?:, (\d+))?)?/.exec(word)
    const two = (n: string | undefined): string => (n ?? '0').padStart(2, '0')
    if (/^(?:null|none|nil|undefined)$/i.test(word)) out.push(null)
    else if (/^(?:true|false)$/i.test(word)) out.push(word.toLowerCase() === 'true')
    else if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(word)) out.push(Number(word))
    else if (wrapped) out.push(wrapped[1]!)
    else if (date) out.push(`${date[1]}-${two(date[2])}-${two(date[3])}${date[4] === undefined ? '' : ` ${two(date[4])}:${two(date[5])}:${two(date[6])}`}`)
    else out.push(word)
  }
  return out
}

const written = (value: Value, engine: Engine): string => {
  if (value === null) return 'NULL'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return engine === 'mssql' || engine === 'oracle' ? (value ? '1' : '0') : value ? 'TRUE' : 'FALSE'
  return literal(value, 'text', engine)
}

/** Puts values where the query has `?`, `$1`, `%s`, `:name`, `%(name)s` or `@p1`, and leaves text and comments alone. */
export function fillIn(sql: string, values: Value[], named: Record<string, Value>, engine: Engine): { sql: string; filled: number; open: number } {
  let filled = 0
  let open = 0
  let next = 0
  const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(named, name)
  const put = (value: Value | undefined, as: string): string => { if (value === undefined) { open++; return as } filled++; return written(value, engine) }
  const out = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\d+)|%\((\w+)\)s|%s|@[pP](\d+)\b|::\w+|:(\w+)|\?/g, (all, dollar: string | undefined, python: string | undefined, at: string | undefined, colon: string | undefined) => {
    if (dollar !== undefined) return put(values[Number(dollar) - 1], all)
    if (python !== undefined) return put(has(python) ? named[python] : undefined, all)
    if (at !== undefined) return put(has(`p${at}`) ? named[`p${at}`] : values[Number(at)] ?? values[Number(at) - 1], all)
    if (colon !== undefined) return has(colon) ? put(named[colon], all) : /^\d+$/.test(colon) ? put(values[Number(colon) - 1], all) : all
    if (all === '%s' || all === '?') return put(values[next++], all)
    return all
  })
  return { sql: out, filled, open }
}

const tidy = (sql: string): string => sql.trim().replace(/;?\s*$/, '')

/**
 * Finds the query in lines copied from the log of an app or of a server, with the values that the log gives beside it.
 * Null when the text is a plain query, or nothing that is known.
 */
export function fromLog(text: string, engine: Engine): FromLog | null {
  const all = text.replace(/\r\n/g, '\n').trim()
  if (!all || all.length > 200_000 || !START.test(all)) return null
  const done = (from: string, sql: string, values: Value[], named: Record<string, Value> = {}, error?: string): FromLog => {
    const made = fillIn(tidy(sql), values, named, engine)
    return { from, ...made, ...(error ? { error: error.trim() } : {}) }
  }

  // PostgreSQL's own log: ERROR, then STATEMENT, and the values under DETAIL when it logs them.
  const pgStatement = /^.*?\b(?:STATEMENT|statement|execute [^:]*):\s+([\s\S]*?)(?=\n\S*\s*(?:\d{4}-\d\d-\d\d|ERROR|LOG|DETAIL|HINT|CONTEXT|FATAL|WARNING)\b|$)/m.exec(all)
  if (pgStatement && /\b(?:ERROR|LOG|DETAIL):/.test(all)) {
    const detail = /parameters:\s*(.*)$/m.exec(all)?.[1] ?? ''
    const values: Value[] = []
    for (const m of detail.matchAll(/\$(\d+) = (NULL|'(?:[^']|'')*')/g)) values[Number(m[1]) - 1] = m[2] === 'NULL' ? null : m[2]!.slice(1, -1).replaceAll("''", "'")
    return done('PostgreSQL log', pgStatement[1]!, values, {}, /ERROR:\s+(.*)$/m.exec(all)?.[1])
  }

  // Rails: the query, two spaces, and pairs of name and value.
  const rails = /^(?:.*?\(\d+(?:\.\d+)?ms\)\s+)?((?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[\s\S]*?)\s+(\[\[[\s\S]*\]\])\s*$/i.exec(all.split('\n').find((l) => /\[\[.*\]\]\s*$/.test(l)) ?? '')
  if (rails) {
    const values = [...rails[2]!.matchAll(/\[\s*(?:"(?:[^"\\]|\\.)*"|nil)\s*,\s*((?:"(?:[^"\\]|\\.)*"|[^\]])*?)\s*\]/g)].map((m) => readValues(m[1]!)[0] ?? null)
    return done('Rails log', rails[1]!, values, {}, /(?:PG::\w+|Mysql2::Error|ActiveRecord::\w+):\s*(.*)$/m.exec(all)?.[1])
  }

  // Hibernate: the query, and a line for each value.
  if (/binding parameter/.test(all)) {
    const sql = /(?:Hibernate:|org\.hibernate\.SQL\s*[-:]?)\s*([\s\S]*?)(?=\n.*binding parameter|$)/.exec(all)?.[1] ?? ''
    const values: Value[] = []
    for (const m of all.matchAll(/binding parameter (?:\[(\d+)\] as \[(\w+)\] - \[([\s\S]*?)\]|\((\d+):(\w+)\) <- \[([\s\S]*?)\])\s*$/gm)) {
      const [at, type, raw] = m[1] ? [m[1], m[2]!, m[3]!] : [m[4]!, m[5]!, m[6]!]
      values[Number(at) - 1] = raw === 'null' ? null : /^(?:BIGINT|INTEGER|SMALLINT|TINYINT|NUMERIC|DECIMAL|DOUBLE|FLOAT|REAL)$/i.test(type) && /^-?[\d.]+$/.test(raw) ? Number(raw) : /^BOOLEAN$/i.test(type) ? raw === 'true' : raw
    }
    if (START.test(sql)) return done('Hibernate log', sql, values)
  }

  // Django: (0.001) SELECT … ; args=(5, 'a')
  const django = /^(?:\(\d+\.\d+\)\s+)?([\s\S]*?);\s*args=([\s\S]*?)(?:;\s*alias=\w+)?\s*$/.exec(all)
  if (django && START.test(django[1]!)) return done('Django log', django[1]!, django[2]!.trim() === 'None' ? [] : readValues(django[2]!))

  // Prisma: prisma:query SELECT …, with Params: [5,"a"] on the same or the next line.
  const prisma = /prisma:query\s+([\s\S]*?)(?:\n?\s*(?:prisma:\w+\s+)?[Pp]arams:\s*(\[[\s\S]*?\]))?\s*(?:\n\s*Duration:.*)?$/.exec(all)
  if (prisma && START.test(prisma[1]!)) return done('Prisma log', prisma[1]!, prisma[2] ? readValues(prisma[2]) : [])

  // Sequelize: Executing (default): SELECT …; and the values after it when there are any.
  const sequelize = /Executing \([^)]*\):\s*([\s\S]*?)(?:;\s*(?:"?\{[\s\S]*\}"?|\[[\s\S]*\]|\d+(?:,\s*[\s\S]*)?))?\s*$/.exec(all)
  if (sequelize && START.test(sequelize[1]!)) {
    const rest = all.slice(all.indexOf(sequelize[1]!) + sequelize[1]!.length).replace(/^;\s*/, '')
    return done('Sequelize log', sequelize[1]!, rest ? readValues(rest) : [])
  }

  // SQLAlchemy: the query, and on the next line the values as a tuple or as names with values.
  const alchemy = /(?:sqlalchemy\.engine\.\w+\s+)([\s\S]*?)\n.*?(?:sqlalchemy\.engine\.\w+\s+)?(?:\[[^\]]*\]\s*)?(\{[\s\S]*\}|\([\s\S]*\))\s*$/.exec(all)
  if (alchemy && START.test(alchemy[1]!)) {
    const [, sql, given] = alchemy
    if (given!.startsWith('{')) {
      const named: Record<string, Value> = {}
      for (const m of given!.matchAll(/'(\w+)':\s*((?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^,}])+)/g)) named[m[1]!] = readValues(m[2]!)[0] ?? null
      return done('SQLAlchemy log', sql!, [], named)
    }
    return done('SQLAlchemy log', sql!, readValues(given!))
  }

  // Anything else: a query with places for values, and a list of values on the line after it.
  const lines = all.split('\n')
  const last = lines.at(-1)!.trim()
  const list = /^(?:(?:params?|parameters|args|values|bindings|with)\s*[:=]?\s*)?(\[[\s\S]*\]|\([\s\S]*\))$/i.exec(last)
  const before = lines.slice(0, -1).join('\n').replace(/^.*?(?=\b(?:SELECT|INSERT|UPDATE|DELETE|WITH|MERGE|CALL)\b)/is, '')
  if (list && lines.length > 1 && START.test(before) && /\?|\$\d|%s|@p\d/i.test(before)) return done('a log', before, readValues(list[1]!))
  return null
}
