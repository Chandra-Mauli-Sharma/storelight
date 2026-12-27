/**
 * Neo4j: nodes with labels, and relationships between them, asked in Cypher.
 * Each label is a table in the schema `nodes`, and each type of relationship one in `relationships`.
 */
import type { TableDraft } from './ddl'
import { isObject, readJson, type Json } from './elastic'
import { tokenize, type Judgement, type Statement, type Token } from './sql'
import { isClipped, type BrowseRequest, type Cell, type ColumnFilter, type ColumnKind, type FindRequest, type RowChange, type TableColumn, type TableDetail } from './types'

export const NODES = 'nodes'
export const RELATIONSHIPS = 'relationships'
/** Columns that are not properties. Their names cannot be those of one that somebody made without quotes. */
export const ID = '<id>'
export const LABELS = '<labels>'
export const FROM = '<from>'
export const TO = '<to>'
export const TYPE = '<type>'
const OWN = new Set([ID, LABELS, FROM, TO, TYPE])

export function cypherKind(type: string): ColumnKind {
  if (type === 'integer' || type === 'float') return 'number'
  if (type === 'boolean') return 'boolean'
  if (/^(?:date|(?:zoned|local) (?:date)?time)$/.test(type)) return 'temporal'
  if (/^(?:list|map|node|relationship|path|vector)/.test(type)) return 'json'
  return type === 'bytes' ? 'binary' : type === 'duration' || type === 'point' ? 'other' : 'text'
}
export const cypherColumn = (name: string, type: string, more: Partial<TableColumn> = {}): TableColumn => ({ name, type, kind: cypherKind(type), nullable: true, default: null, primaryKey: false, generated: false, autoIncrement: false, comment: '', ...more })
export const NODE_COLUMNS = [cypherColumn(ID, 'string', { nullable: false, primaryKey: true, generated: true }), cypherColumn(LABELS, 'list<string>', { nullable: false, generated: true })]
export const LINK_COLUMNS = [
  cypherColumn(ID, 'string', { nullable: false, primaryKey: true, generated: true }),
  cypherColumn(FROM, 'string', { nullable: false, comment: 'The <id> of the node where it starts' }), cypherColumn(TO, 'string', { nullable: false, comment: 'The <id> of the node where it ends' }),
]
/** A property that holds different things in different nodes says so. */
export const joinCypher = (a: string, b: string): string => (!a || a === b ? b : !b ? a : a.startsWith('list') && b.startsWith('list') ? 'list' : 'mixed')

/* Names and values */

export const cypherName = (name: string): string => {
  if (name.includes('\0')) throw new Error('A name cannot contain a NUL character.')
  // Neo4j reads \u0060 as a backtick before anything else.
  return `\`${name.replaceAll('`', '``').replace(/\\(?=u)/gi, '\\u005C')}\``
}
export const cypherText = (text: string): string => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n').replaceAll('\r', '\\r')}'`
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const CALLS: Record<string, string> = { date: 'date', 'local datetime': 'localdatetime', 'zoned datetime': 'datetime', 'local time': 'localtime', 'zoned time': 'time', duration: 'duration' }

function valueText(value: Json, inside = ''): string {
  if (value === null) return 'null'
  if (typeof value === 'string') return inside && inside !== 'string' ? cypherValue(value, inside, 'The list') : cypherText(value)
  if (Array.isArray(value)) return `[${value.map((v) => valueText(v, inside)).join(', ')}]`
  if (isObject(value)) return `{${Object.entries(value).map(([k, v]) => `${cypherName(k)}: ${valueText(v)}`).join(', ')}}`
  const text = JSON.stringify(value)
  return inside === 'float' ? cypherValue(text, inside, 'The list') : text
}
/** The text in a cell as a value of Cypher, of the type that the property holds. */
export function cypherValue(text: string, type: string, name: string): string {
  const t = text.trim()
  const refuse = (what: string): never => { throw new Error(`"${text.slice(0, 60)}" is not ${what}, which ${name} holds.`) }
  if (type === 'string') return cypherText(text)
  if (type === 'integer') return /^[+-]?\d+$/.test(t) ? t.replace('+', '') : refuse('a whole number')
  if (type === 'float') return /^-?infinity$/i.test(t) ? t.replace(/infinity/i, 'Infinity') : /^nan$/i.test(t) ? 'NaN' : !NUMBER.test(t) ? refuse('a number') : /[.e]/i.test(t) ? t.replace('+', '').replace(/^(-?)\./, '$10.').replace(/\.(?=e|$)/i, '.0') : `${t.replace('+', '')}.0`
  if (type === 'boolean') return /^(?:true|1)$/i.test(t) ? 'true' : /^(?:false|0)$/i.test(t) ? 'false' : refuse('true or false')
  if (CALLS[type]) return `${CALLS[type]}(${cypherText(type.endsWith('datetime') ? t.replace(/^(\d{4}-\d\d-\d\d) (?=\d)/, '$1T') : t)})`
  if (type === 'point') {
    const parts = /^SRID=(\d+);\s*POINT(?: Z)?\s*\(\s*(\S+)\s+(\S+?)(?:\s+(\S+?))?\s*\)$/i.exec(t)
    if (!parts || parts.slice(2).some((p) => p !== undefined && !NUMBER.test(p))) return refuse('a point such as SRID=4326;POINT (77.2 28.6)')
    return `point({srid: ${parts[1]}, x: ${parts[2]}, y: ${parts[3]}${parts[4] === undefined ? '' : `, z: ${parts[4]}`}})`
  }
  if (type.startsWith('list')) {
    let value: Json
    try { value = readJson(t) } catch { return refuse('a list such as ["a", "b"]') }
    return Array.isArray(value) ? valueText(value, /^list<(.+)>$/.exec(type)?.[1]) : refuse('a list such as ["a", "b"]')
  }
  if (type === 'bytes' || type.startsWith('vector')) throw new Error(`${name} holds ${type === 'bytes' ? 'bytes' : 'a vector'}, which cannot be written in Cypher.`)
  // What a new or mixed property holds is seen from how the value is written.
  if (/^-?\d+$/.test(t) && t.replace('-', '').length < 19) return t
  if (/^-?\d+\.\d+$/.test(t) || /^(?:true|false)$/.test(t)) return t
  if (t.startsWith('[')) { try { return valueText(readJson(t)) } catch { /* Written as text. */ } }
  return cypherText(text)
}
export function cypherLiteral(value: string | null, kind: ColumnKind): string {
  if (value === null) return 'null'
  if (kind === 'number' && NUMBER.test(value.trim())) return value.trim().replace(/^\+/, '')
  if (kind === 'boolean' && /^(?:true|false)$/i.test(value.trim())) return value.trim().toLowerCase()
  if (kind === 'json') { try { return valueText(readJson(value)) } catch { /* Written as text. */ } }
  return cypherText(value)
}

/* Reading and changing */

type Fields = Pick<TableDetail, 'schema' | 'name' | 'columns'>
const isLink = (detail: Pick<TableDetail, 'schema'>): boolean => detail.schema === RELATIONSHIPS
const field = (detail: Pick<TableDetail, 'columns'>, name: string): TableColumn => detail.columns.find((c) => c.name === name) ?? cypherColumn(name, '')
/** n for a node and r for a relationship, also in the conditions that people write. */
export const cypherVariable = (detail: Pick<TableDetail, 'schema'>): 'n' | 'r' => (isLink(detail) ? 'r' : 'n')
export const cypherPattern = (detail: Pick<TableDetail, 'schema' | 'name'>): string => (isLink(detail) ? `()-[r:${cypherName(detail.name)}]->()` : `(n:${cypherName(detail.name)})`)
function reference(name: string, detail: Pick<TableDetail, 'schema'>): string {
  const v = cypherVariable(detail)
  return name === ID ? `elementId(${v})` : name === LABELS ? `labels(${v})` : name === FROM ? `elementId(startNode(${v}))` : name === TO ? `elementId(endNode(${v}))` : name === TYPE ? `type(${v})` : `${v}.${cypherName(name)}`
}
/** A mixed property can hold 5 as a number or as a text. */
function either(value: string, column: TableColumn): string[] {
  const one = cypherValue(value, column.type, column.name)
  return column.type === 'mixed' && !one.startsWith("'") ? [one, cypherText(value)] : [one]
}
const contains = (what: string, op: string, text: string): string => `toLower(${what}) ${op} ${cypherText(text.toLowerCase())}`

function condition({ column, op, value }: ColumnFilter, detail: Fields): string {
  const col = field(detail, column)
  const what = reference(column, detail)
  if (col.type.startsWith('list') && !op.startsWith('is')) {
    const type = /^list<(.+)>$/.exec(col.type)?.[1] ?? ''
    if (op === '=' && value.trim().startsWith('[')) return `${what} = ${cypherValue(value, col.type, column)}`
    if (op === '=' || op === '!=') return `${op === '!=' ? 'NOT ' : ''}${cypherValue(value, type, column)} IN ${what}`
    if (op === 'contains' || op === 'starts with') return `any(x IN ${what} WHERE ${contains('toStringOrNull(x)', op === 'contains' ? 'CONTAINS' : 'STARTS WITH', value)})`
    throw new Error(`${column} holds a list. Look for one of its values with = or contains.`)
  }
  switch (op) {
    case 'is null': return `${what} IS NULL`
    case 'is not null': return `${what} IS NOT NULL`
    case '=': case '!=': {
      const all = either(value, col)
      if (all.length > 1) return `${op === '!=' ? 'NOT ' : ''}${what} IN [${all.join(', ')}]`
      return `${what} ${op === '=' ? '=' : '<>'} ${all[0]}`
    }
    case 'in': {
      const values = value.split(',').map((v) => v.trim()).filter(Boolean)
      if (!values.length) throw new Error(`Enter at least one value for ${column}, separated by commas.`)
      return `${what} IN [${values.flatMap((v) => either(v, col)).join(', ')}]`
    }
    case 'contains': return contains(`toStringOrNull(${what})`, 'CONTAINS', value)
    case 'starts with': return contains(`toStringOrNull(${what})`, 'STARTS WITH', value)
    default: return `${what} ${op} ${cypherValue(value, col.type, column)}`
  }
}
function where(request: Pick<BrowseRequest, 'filters' | 'rawWhere'>, detail: Fields): string {
  const parts = request.filters.map((f) => condition(f, detail))
  // The line break keeps a comment at the end from swallowing the bracket.
  if (request.rawWhere.trim()) parts.push(`(${request.rawWhere.trim()}\n)`)
  return parts.length ? `\nWHERE ${parts.join(' AND ')}` : ''
}
export function browseCypher(request: BrowseRequest, detail: Fields, paged = true): string {
  const { sort } = request
  // In the order that they are kept in, no sorting is needed. Nodes with the same value would change places without the second part.
  const order = sort ? `\nORDER BY ${reference(sort.column, detail)}${sort.descending ? ' DESC' : ''}${sort.column === ID ? '' : `, ${reference(ID, detail)}`}` : ''
  const page = paged ? `\n${request.offset ? `SKIP ${Math.trunc(request.offset)} ` : ''}LIMIT ${Math.trunc(request.limit)}` : ''
  return `MATCH ${cypherPattern(detail)}${where(request, detail)}\nRETURN ${cypherVariable(detail)}${order}${page}`
}
export const countCypher = (request: BrowseRequest, detail: Fields): string => `MATCH ${cypherPattern(detail)}${where(request, detail)}\nRETURN count(*) AS count`

export function findCypher(detail: Fields, { text, exact }: FindRequest, limit: number): { sql: string; columns: string[] } | null {
  const tests = detail.columns.filter((c) => !OWN.has(c.name) && c.kind !== 'binary' && c.type !== 'point' && !(exact && c.kind === 'json')).flatMap((c) => {
    try { return [{ name: c.name, test: condition({ column: c.name, op: exact ? '=' : 'contains', value: text }, detail) }] } catch { return [] }
  })
  if (!tests.length) return null
  const shown = tests.flatMap(({ name, test }, i) => [`coalesce(${test}, false) AS h${i}`, `${field(detail, name).kind === 'json' ? `reduce(s = '', x IN ${reference(name, detail)} | s + ' ' + coalesce(toStringOrNull(x), ''))` : `toStringOrNull(${reference(name, detail)})`} AS v${i}`])
  return { sql: `MATCH ${cypherPattern(detail)}\nWHERE ${tests.map((t) => t.test).join(' OR ')}\nRETURN ${shown.join(', ')}\nLIMIT ${limit}`, columns: tests.map((t) => t.name) }
}

/** The same two questions as for SQL. */
export function summaryCypher(request: BrowseRequest, detail: Fields, column: TableColumn, ranged: boolean, top: number): [string, string] {
  const what = column.kind === 'json' ? null : reference(column.name, detail)
  if (!what) throw new Error('A column of this type cannot be summarized.')
  const start = `MATCH ${cypherPattern(detail)}${where(request, detail)}`
  return [
    `${start}\nRETURN count(*) AS s_total, count(${what}) AS s_filled, count(DISTINCT ${what}) AS s_different, ${ranged ? `min(${what}) AS s_low, max(${what}) AS s_high` : 'null AS s_low, null AS s_high'}, ${column.kind === 'number' ? `avg(${what})` : 'null'} AS s_average`,
    `${start}\nWITH ${what} AS s_value WHERE s_value IS NOT NULL\nRETURN s_value, count(*) AS s_n ORDER BY s_n DESC, s_value LIMIT ${top}`,
  ]
}

/** The connection takes this number as the number of rows that were changed. */
const CHANGED = 'RETURN count(*) AS changed'
export const saysChanged = (sql: string): boolean => sql.trimEnd().endsWith(CHANGED)

const properties = (values: Record<string, string | null>, detail: Fields): string => {
  const own = Object.entries(values).filter(([name, value]) => !OWN.has(name) && value !== null)
  return own.length ? ` {${own.map(([name, value]) => `${cypherName(name)}: ${cypherValue(value!, field(detail, name).type, name)}`).join(', ')}}` : ''
}
/** Whether a value can be looked for as it is shown. */
const comparable = (column: TableColumn, cell: Cell | undefined): boolean => cell !== undefined && !isClipped(cell) && !OWN.has(column.name) && (cell === null || (/^(?:string|integer|boolean|date|local datetime|zoned datetime)$/.test(column.type)))
export function changeCypher(change: RowChange, detail: Fields): string {
  const v = cypherVariable(detail)
  if (change.type === 'insert') {
    if (!isLink(detail)) return `CREATE (n:${cypherName(detail.name)}${properties(change.values, detail)})\n${CHANGED}`
    const { [FROM]: from, [TO]: to } = change.values
    if (!from || !to) throw new Error(`A relationship needs the ${ID} of a node in ${FROM} and in ${TO}.`)
    return `MATCH (a), (b) WHERE elementId(a) = ${cypherText(from)} AND elementId(b) = ${cypherText(to)}\nCREATE (a)-[r:${cypherName(detail.name)}${properties(change.values, detail)}]->(b)\n${CHANGED}`
  }
  const id = change.key[ID]
  if (!id) throw new Error(`The ${ID} of this ${isLink(detail) ? 'relationship' : 'node'} is missing.`)
  const same = Object.entries(change.before ?? {}).flatMap(([name, cell]) => {
    const column = field(detail, name)
    return comparable(column, cell) ? [cell === null ? `${reference(name, detail)} IS NULL` : `${reference(name, detail)} = ${cypherValue(cell as string, column.type, name)}`] : []
  })
  const start = `MATCH ${cypherPattern(detail)} WHERE ${[`elementId(${v}) = ${cypherText(id)}`, ...same].join(' AND ')}`
  if (change.type === 'delete') return `${start}\nDELETE ${v}\n${CHANGED}`
  const names = Object.keys(change.set)
  if (!names.length) throw new Error('There is nothing to update.')
  if (names.some((n) => OWN.has(n))) throw new Error('A relationship cannot be moved to other nodes. Make a new one and delete this one.')
  return `${start}\nSET ${names.map((n) => `${reference(n, detail)} = ${change.set[n] === null ? 'null' : cypherValue(change.set[n]!, field(detail, n).type, n)}`).join(', ')}\n${CHANGED}`
}

/** One row of a file as a map. A gap leaves the property out. */
export const cypherRow = (row: (string | null)[], columns: string[], detail: Pick<TableDetail, 'columns'>): string =>
  `{${columns.flatMap((name, i) => { const value = row[i]; return value === null || value === undefined || name === ID || name === LABELS || name === TYPE ? [] : [`${cypherName(name)}: ${name === FROM || name === TO ? cypherText(value) : cypherValue(value, field(detail, name).type, name)}`] }).join(', ')}}`
export function insertCypher(columns: string[], rows: string[], detail: Fields): string {
  const start = `UNWIND [\n${rows.join(',\n')}\n] AS row`
  if (!isLink(detail)) return `${start}\nCREATE (n:${cypherName(detail.name)}) SET n = row\n${CHANGED}`
  if (!columns.includes(FROM) || !columns.includes(TO)) throw new Error(`Relationships need the columns ${FROM} and ${TO}, with the ${ID} of a node in each.`)
  const own = columns.filter((c) => !OWN.has(c))
  return `${start}\nMATCH (a), (b) WHERE elementId(a) = row.${cypherName(FROM)} AND elementId(b) = row.${cypherName(TO)}\nCREATE (a)-[r:${cypherName(detail.name)}]->(b)${own.length ? ` SET ${own.map((c) => `r.${cypherName(c)} = row.${cypherName(c)}`).join(', ')}` : ''}\n${CHANGED}`
}
/** Deletes everything with a label or type, in parts, because all at once could need more memory than the server has. */
export const dropCypher = (schema: string, name: string): string => {
  const v = cypherVariable({ schema })
  return `MATCH ${cypherPattern({ schema, name })}\nCALL (${v}) { ${v === 'n' ? 'DETACH ' : ''}DELETE ${v} } IN TRANSACTIONS OF 10000 ROWS`
}
/** A label is there as soon as a node has it, so only what the file says has to be remembered. */
export const cypherFields = (draft: Pick<TableDraft, 'columns'>): TableColumn[] => [...NODE_COLUMNS, ...draft.columns.map((c) => cypherColumn(c.name, c.type))]

/** The label or type whose nodes a query gives as they are, so that they can be edited. */
export function cypherSource(sql: string): { schema: string; name: string } | null {
  const tokens = tokenize(sql, 'neo4j').filter((t) => t.kind !== 'comment')
  const last = tokens.findLastIndex((t) => t.kind === 'word' && t.depth === 0 && /^return$/i.test(t.text))
  const name = tokens[last + 1]
  if (last < 0 || name?.kind !== 'word' || (tokens[last + 2] && !/^(?:order|skip|offset|limit)$/i.test(tokens[last + 2]!.text))) return null
  for (const [i, t] of tokens.slice(0, last).entries()) {
    const label = tokens[i + 2]
    if (t.text !== name.text || tokens[i + 1]?.text !== ':' || (label?.kind !== 'word' && label?.kind !== 'ident')) continue
    const before = tokens[i - 1]?.text
    if (before === '(' || before === '[') return { schema: before === '(' ? NODES : RELATIONSHIPS, name: plain(label) }
  }
  return null
}

/* What a statement does */

export function splitCypher(script: string): Statement[] {
  const out: Statement[] = []
  let first: Token | null = null
  let last: Token | null = null
  const add = (): void => { if (first && last) out.push({ sql: script.slice(first.start, last.end), start: first.start, end: last.end }); first = last = null }
  for (const t of tokenize(script, 'neo4j')) {
    if (t.kind === 'semicolon') add()
    else if (t.kind !== 'comment') { first ??= t; last = t }
  }
  add()
  return out
}

const plain = (t: Token): string => (t.kind === 'ident' ? t.text.slice(1, -1).replaceAll('``', '`') : t.text)
const SCHEMA_THINGS = /^(?:OR|INDEX|CONSTRAINT|RANGE|TEXT|POINT|LOOKUP|FULLTEXT|VECTOR|DATABASE|COMPOSITE|STANDARD|USER|ROLE|IMMUTABLE|ALIAS|SERVER|AUTH|GRAPH)$/
/** Procedures that only read. Any other can do anything. */
const READS = /^(?:db\.(?:labels|relationshipTypes|propertyKeys|schema\.\w+|info|ping|index\.(?:fulltext\.(?:queryNodes|queryRelationships|listAvailableAnalyzers)|vector\.(?:queryNodes|queryRelationships)))|dbms\.(?:components|info|listConfig|showCurrentUser|queryJmx|listCapabilities)|tx\.getMetaData|apoc\.(?:meta\.(?:schema|stats|nodeTypeProperties|relTypeProperties|data|graph|graphSample|subGraph)|help|path\.\w+|neighbors\.\w+|algo\.\w+))$/i
/** The words that say something, and not names of labels, properties or variables. */
function keywords(tokens: Token[]): { word: string; at: number; depth: number }[] {
  return tokens.flatMap((t, at) => (t.kind !== 'word' || /^[.:|&!$]$/.test(tokens[at - 1]?.text ?? '') || (tokens[at + 1]?.text === ':' && tokens[at + 1]?.kind === 'symbol') || tokens[at + 1]?.text === '.' ? [] : [{ word: t.text.toUpperCase(), at, depth: t.depth }]))
}
function procedures(tokens: Token[], words: { word: string; at: number }[]): string[] {
  return words.filter((w) => w.word === 'CALL' && !/^[({]$/.test(tokens[w.at + 1]?.text ?? '')).map(({ at }) => {
    let name = tokens[at + 1] ? plain(tokens[at + 1]!) : ''
    for (let i = at + 2; tokens[i]?.text === '.' && tokens[i + 1]; i += 2) name += `.${plain(tokens[i + 1]!)}`
    return name
  })
}

export function judgeCypher(sql: string): Judgement {
  const tokens = tokenize(sql, 'neo4j').filter((t) => t.kind !== 'comment')
  let from = 0
  const at = (i: number): string => tokens[i]?.text.toUpperCase() ?? ''
  if (at(from) === 'CYPHER') { from++; while (/^\d/.test(at(from)) || tokens[from + 1]?.text === '=') from += tokens[from + 1]?.text === '=' ? 3 : 1 }
  // Only the plan is made.
  if (at(from) === 'EXPLAIN') return { verb: 'EXPLAIN', effect: 'read', dangers: [] }
  if (at(from) === 'PROFILE') from++
  const rest = tokens.slice(from)
  // Escapes are read before everything else, so they could spell any word.
  if (rest.some((t) => t.kind !== 'string' && /\\u/i.test(sql.slice(t.start, t.end + 1)))) return { verb: '', effect: 'unknown', dangers: [] }
  const words = keywords(rest)
  const verb = words[0]?.word ?? ''
  const next = rest[1]
  const has = (...names: string[]): boolean => words.some((w) => names.includes(w.word))
  if (verb === 'SHOW' && !has('TERMINATE')) return { verb, effect: 'read', dangers: [] }
  if (/^(?:DROP|ALTER|GRANT|DENY|REVOKE|RENAME|START|STOP|ENABLE|DEALLOCATE|REALLOCATE|DRYRUN)$/.test(verb) || (verb === 'CREATE' && next?.kind === 'word' && SCHEMA_THINGS.test(next.text.toUpperCase()) && rest[2]?.text !== '=')) {
    const what = (next?.text ?? '').toUpperCase()
    return { verb, effect: 'schema', dangers: verb === 'DROP' && /^(?:DATABASE|COMPOSITE)$/.test(what) ? ['It permanently deletes a database and everything in it.'] : /^(?:REVOKE|DENY|STOP|DEALLOCATE)$/.test(verb) ? ['It takes something away from people who use this server.'] : [] }
  }
  if (has('TERMINATE')) return { verb, effect: 'unknown', dangers: [] }
  if (procedures(rest, words).some((p) => !READS.test(p))) return { verb, effect: 'unknown', dangers: [] }
  if (!has('CREATE', 'MERGE', 'SET', 'DELETE', 'REMOVE', 'FOREACH', 'INSERT')) return { verb, effect: /^(?:MATCH|OPTIONAL|RETURN|WITH|UNWIND|CALL|LOAD|USE|FINISH|LET|FOR|FILTER|ORDER|LIMIT|SKIP|OFFSET|WHEN)$/.test(verb) || rest[0]?.text === '{' ? 'read' : 'unknown', dangers: [] }
  const dangers: string[] = []
  // A pattern with a map or a condition finds some of them. Without either, all are meant.
  const chosen = has('WHERE', 'LIMIT', 'FILTER') || !has('MATCH') || words.filter((w) => w.word === 'MATCH').some((w) => {
    for (let i = w.at + 1; i < rest.length && !words.some((x) => x.at === i && /^(?:SET|DELETE|DETACH|REMOVE|RETURN|WITH|CREATE|MERGE|CALL|UNWIND|FOREACH)$/.test(x.word)); i++) if (rest[i]!.text === '{') return true
    return false
  })
  if (!chosen && has('DELETE')) dangers.push('It has no WHERE, so it deletes everything that it matches.')
  else if (!chosen && has('SET', 'REMOVE')) dangers.push('It has no WHERE, so it changes everything that it matches.')
  return { verb: verb === 'MATCH' ? (words.find((w) => /^(?:DELETE|SET|REMOVE|MERGE|CREATE)$/.test(w.word))?.word ?? verb) : verb, effect: 'write', dangers }
}

/** Why an AI tool may not send a statement as a plain read, or null when it may. */
export function cypherAiObjection(sql: string): string | null {
  const tokens = tokenize(sql, 'neo4j').filter((t) => t.kind !== 'comment')
  const words = keywords(tokens)
  if (words.some((w) => w.word === 'LOAD')) return 'LOAD CSV reads files and web addresses, which is more than this database.'
  if (words[0]?.word === 'SHOW' && words.some((w) => /^(?:SETTING|SETTINGS)$/.test(w.word))) return 'The settings of the server are not accepted here.'
  if (words[0]?.word === 'EXPLAIN' && procedures(tokens, words).some((p) => !READS.test(p))) return 'This procedure can do more than read.'
  // Functions of APOC that run a query, or reach files and settings.
  const outside = tokens.find((t, i) => /^apoc$/i.test(plain(t)) && tokens[i + 1]?.text === '.' && /^(?:cypher|load|import|export|static|config|systemdb|trigger|custom|periodic|uuid)$/i.test(plain(tokens[i + 2] ?? t)))
  return outside ? 'This function of APOC can do more than read.' : null
}

/** What could show a private name in a way that looking for names does not find. */
export function cypherPrivacyObjection(sql: string, hidden: { tables: string[]; columns: string[] }): string | null {
  const why = 'is not accepted, because the user keeps some names private.'
  if (/\\u/i.test(sql)) return `A name in escapes ${why}`
  const tokens = tokenize(sql, 'neo4j').filter((t) => t.kind !== 'comment')
  for (const [i, t] of tokens.entries()) {
    const before = tokens[i - 1]
    if (t.text === '$' && tokens[i + 1]?.text === '(') return `A name that is worked out while it runs ${why}`
    if (t.text === '[' && before && (before.kind === 'ident' || before.text === ')' || before.text === ']' || (before.kind === 'word' && !/^(?:IN|RETURN|WITH|UNWIND|AND|OR|NOT|WHERE|THEN|ELSE|WHEN|BY|XOR|AS)$/i.test(before.text)))) {
      // The place in a list is a number.
      const inside = tokens.slice(i + 1, tokens.findIndex((x, j) => j > i && x.text === ']'))
      if (!inside.every((x) => /^(?:\d+(?:\.\.\d*)?|[-.])$/.test(x.text))) return `A property whose name is in [ ] ${why} Write it after a dot.`
    }
    if (/^apoc$/i.test(plain(t)) && tokens[i + 1]?.text === '.') return `APOC ${why}`
  }
  if (!hidden.tables.length) return null
  // Without a label, a pattern finds the private ones too.
  const labelled = new Set<string>()
  const say = 'Give every node and relationship in a pattern a label or type, because the user keeps some private.'
  let inMatch = false
  const words = new Map(keywords(tokens).map((w) => [w.at, w.word]))
  for (const [i, t] of tokens.entries()) {
    const word = words.get(i)
    if (word === 'MATCH' || word === 'MERGE') inMatch = true
    else if (word && /^(?:WHERE|RETURN|WITH|SET|DELETE|UNWIND|CALL|CREATE)$/.test(word)) inMatch = false
    if (t.text !== '(' && t.text !== '[') { if (/^[-<>]$/.test(t.text) && tokens[i + 1]?.text === '-' && inMatch) return say; continue }
    const close = t.text === '(' ? ')' : ']'
    let end = i + 1
    while (end < tokens.length && tokens[end]!.text !== close) end++
    const [previous, after] = [tokens[i - 1]?.text ?? '', tokens[end + 1]?.text ?? '']
    const inPattern = t.text === '[' ? previous === '-' : (inMatch && !/^(?:shortestPath|allShortestPaths)$/i.test(previous) && tokens[i + 1]?.text !== '(') || /^[->]$/.test(previous) || /^[-<]$/.test(after)
    if (!inPattern) continue
    const own = tokens.slice(i + 1, end)
    if (own.some((x) => x.text === ':') && !own.some((x) => x.text === '!' || x.text === '%')) { if (own[0]!.text !== ':') labelled.add(plain(own[0]!)); continue }
    if (own.length === 1 && labelled.has(plain(own[0]!))) continue
    return say
  }
  return null
}
