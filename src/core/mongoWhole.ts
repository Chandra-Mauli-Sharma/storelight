/** Work on whole MongoDB databases: backups, how collections belong together, their structure, and made-up documents. */
import { type Binary, type BSONRegExp, type Code, type Db, type DBRef, type Document, type ObjectId as Id, type Timestamp } from 'mongodb'
import type { SchemaShape } from '../shared/compare'
import type { Diagram, DiagramKey } from '../shared/diagram'
import { singularOf } from '../shared/codeFrom'
import { judgeMongo, mongoCollection, mongoKey, mongoLiteral, parseMongo, splitMongo } from '../shared/mongo'
import { rowMaker, type ColumnPlan, type TestDataContext } from '../shared/testData'
import type { ForeignKey, TableColumn, TableDetail } from '../shared/types'
import type { BackupSink } from './backup'
import { DbError, toErrorInfo } from './errors'
import { mongoColumn, type MongoSession } from './mongo'
import { cellOf, gatherFields, jsonText, mainType, namesOf, READ_AS, rowOf, typeOf, type FieldStats } from './mongoValues'

/** A value the way the shell of MongoDB writes it, so that both it and Storelight can read a backup. */
export function shellText(value: unknown): string {
  const type = typeOf(value)
  switch (type) {
    case 'null': case 'string': case 'bool': case 'int': return jsonText(value)
    case 'double': { const n = Number(value); return Number.isInteger(n) || !Number.isFinite(n) ? `Double(${Object.is(n, -0) ? '-0' : n})` : String(n) }
    case 'long': return `NumberLong("${String(value)}")`
    case 'decimal': return `NumberDecimal("${String(value)}")`
    case 'objectId': return `ObjectId("${(value as Id).toHexString()}")`
    case 'uuid': return `UUID("${(value as Binary).toUUID().toHexString(true)}")`
    case 'binary': case 'binData': return `BinData(${(value as Binary).sub_type}, "${(value as Binary).toString('base64')}")`
    case 'date': {
      const at = (value as Date).getTime()
      if (Number.isNaN(at)) break
      // The shell only reads years of four digits.
      return at >= -62167219200000 && at < 253402300800000 ? `ISODate("${(value as Date).toISOString()}")` : `new Date(${at})`
    }
    case 'regex': { const { pattern, options } = value as BSONRegExp; if (!options.includes('x')) return `RegExp(${JSON.stringify(pattern)}, "${options}")`; break }
    case 'timestamp': return `Timestamp(${(value as Timestamp).getHighBitsUnsigned()}, ${(value as Timestamp).getLowBitsUnsigned()})`
    case 'minKey': return 'MinKey()'
    case 'maxKey': return 'MaxKey()'
    case 'javascript': if (!(value as Code).scope) return `Code(${JSON.stringify(String((value as Code).code))})`; break
    case 'array': return `[${(value as unknown[]).map(shellText).join(', ')}]`
    case 'object': {
      const ref = value as DBRef & { _bsontype?: string }
      const entries = Object.entries(ref._bsontype === 'DBRef' ? { $ref: ref.collection, $id: ref.oid, ...(ref.db ? { $db: ref.db } : {}), ...ref.fields } : (value as object))
      return entries.length ? `{ ${entries.map(([k, v]) => `${mongoKey(k)}: ${shellText(v)}`).join(', ')} }` : '{}'
    }
  }
  return `EJSON.parse(${JSON.stringify(jsonText(value))})`
}

interface Found { name: string; type: string; options: Document }
async function collectionsOf(db: Db): Promise<Found[]> {
  const all = await db.listCollections({}, { nameOnly: false, ...READ_AS }).toArray() as { name: string; type?: string; options?: Document }[]
  return all.filter((c) => !c.name.startsWith('system.')).map((c) => ({ name: c.name, type: c.type ?? 'collection', options: c.options ?? {} })).sort((a, b) => a.name.localeCompare(b.name))
}
const viewText = (c: Found): string => `db.createView(${JSON.stringify(c.name)}, ${JSON.stringify(c.options['viewOn'])}, ${shellText(c.options['pipeline'] ?? [])})`
const createText = (c: Found): string => `db.createCollection(${JSON.stringify(c.name)}${Object.keys(c.options).length ? `, ${shellText(c.options)}` : ''})`
/** The commands that make the indexes of a collection, by name. */
async function indexesOf(db: Db, name: string): Promise<{ name: string; sql: string }[]> {
  const all = await db.collection(name).listIndexes(READ_AS).toArray()
  return all.filter((i) => i['name'] !== '_id_' && !i['clustered']).map(({ key, v: _v, ns: _ns, ...rest }) => ({ name: String(rest['name']), sql: `${mongoCollection(name)}.createIndex(${shellText(key)}, ${shellText(rest)})` }))
}

/* Backups */

const BATCH_CHARS = 1_000_000
const BATCH = 1000

/** Writes commands that build the database again. Returns how many documents they hold. */
export function backupMongo(session: MongoSession, database: string, { write, progress }: BackupSink, signal: AbortSignal): Promise<number> {
  return session.whole(async (client, stop) => {
    const db = client.db(database)
    const { version } = await client.db('admin').command({ buildInfo: 1 })
    const all = await collectionsOf(db)
    await write(`// Storelight backup of the MongoDB database ${JSON.stringify(database)}\n// ${new Date().toISOString()}, from MongoDB ${String(version)}\n// Restore it with Storelight, or with mongosh: mongosh "mongodb://…/${encodeURIComponent(database)}" this-file.js\n`)
    let done = 0
    for (const c of all.filter((x) => x.type !== 'view')) {
      const to = mongoCollection(c.name)
      await write(`\n${createText(c)};\n`)
      let batch: string[] = []
      let size = 0
      const flush = async (): Promise<void> => {
        if (!batch.length) return
        await write(`${to}.insertMany([\n${batch.join(',\n')}\n], { bypassDocumentValidation: true });\n`)
        done += batch.length
        batch = []
        size = 0
        progress(done, c.name)
      }
      const cursor = db.collection(c.name).find({}, READ_AS)
      try {
        for await (const document of cursor) {
          signal.throwIfAborted()
          stop.throwIfAborted()
          const text = shellText(document)
          batch.push(text)
          size += text.length
          if (batch.length >= BATCH || size >= BATCH_CHARS) await flush()
        }
        await flush()
      } finally {
        await cursor.close().catch(() => {})
      }
      for (const index of await indexesOf(db, c.name)) await write(`${index.sql};\n`)
    }
    const views = all.filter((x) => x.type === 'view')
    if (views.length) await write(`\n${views.map((v) => `${viewText(v)};\n`).join('')}`)
    await write('\n// End of the backup\n')
    return done
  })
}

const ALLOWED = new Set(['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany', 'bulkWrite', 'createIndex', 'dropIndex', 'dropIndexes', 'drop', 'renameCollection', 'createCollection', 'createView'])
/** Why a command of a file is not run, or null when it may. A file only changes the database that was chosen. */
export function mongoRestoreObjection(sql: string, database: string): string | null {
  const command = parseMongo(sql)
  if (command.type === 'show') return null
  if (command.type === 'use') return command.database === database ? null : `The file changes to the database ${command.database}. Remove that line to restore into ${database}.`
  if (command.database !== null && command.database !== database) return `The file writes to the database ${command.database}, and not to ${database}.`
  const { name, args: [first] } = command.calls[0]!
  if (judgeMongo(sql).effect === 'read' || ALLOWED.has(name)) return null
  if (name === 'runCommand' && first?.t === 'object' && first.entries[0]?.[0] === 'collMod') return null
  return `The file has the command ${name}, which is not run from a file.`
}

const MAX_COMMAND = 64 * 1024 * 1024
/** Runs a file of commands, however large. Returns how many there were. */
export async function restoreMongo(session: MongoSession, database: string, text: AsyncIterable<string>, signal: AbortSignal, progress: (commands: number) => void): Promise<number> {
  let kept = ''
  let done = 0
  const run = async (sql: string): Promise<void> => {
    signal.throwIfAborted()
    try {
      const objection = mongoRestoreObjection(sql, database)
      if (objection) throw new DbError(objection)
      const [result] = await session.execute(sql, { maxRows: 1 })
      if (result!.cancelled) signal.throwIfAborted()
    } catch (error) {
      signal.throwIfAborted()
      const { message, position: _position, ...info } = toErrorInfo(error)
      throw new DbError(message, { ...info, detail: `${done ? `The first ${done.toLocaleString('en')} commands ran and stay in the database. ` : 'Nothing was changed. '}The problem is in command ${(done + 1).toLocaleString('en')}: ${sql.slice(0, 200)}` })
    }
    progress(++done)
  }
  for await (const piece of text) {
    kept += done === 0 && kept === '' ? piece.replace(/^\uFEFF/, '') : piece
    const found = splitMongo(kept)
    // The last one may go on in the next piece.
    const last = found.pop()
    for (const s of found) await run(s.sql)
    if (last) kept = kept.slice(last.start)
    if (kept.length > MAX_COMMAND) throw new DbError('This file has a command that is too long. It should be a file that Back up made for MongoDB.')
  }
  for (const s of splitMongo(kept)) await run(s.sql)
  if (!done) throw new DbError('This file has no MongoDB commands in it.')
  return done
}

/* Structure */

/** What a comparison looks at: options, indexes and views. */
export function mongoShape(session: MongoSession, schema: string): Promise<SchemaShape> {
  return session.whole(async (client) => {
    const db = client.db(schema)
    const all = await collectionsOf(db)
    const tables: SchemaShape['tables'] = []
    for (const c of all.filter((x) => x.type !== 'view')) {
      tables.push({
        name: c.name, columns: [], partition: c.options['timeseries'] ? 'a time series' : '', options: createText(c),
        parts: (await indexesOf(db, c.name)).map((i) => ({ kind: 'index', ...i })),
        mongo: Object.fromEntries(Object.entries(c.options).map(([k, v]) => [k, shellText(v)])),
      })
    }
    return { flavor: 'MongoDB', tables, enums: [], code: all.filter((x) => x.type === 'view').map((v) => ({ kind: 'view', name: v.name, parts: [viewText(v)], form: `viewOn: ${JSON.stringify(v.options['viewOn'])}, pipeline: ${shellText(v.options['pipeline'] ?? [])}`, needs: [] })) }
  })
}

/* How collections belong together */

const SAMPLE = 100
const VALUES = 20
/** The most collections that every id is looked for in, when its name says nothing. */
const EVERYWHERE = 40

/** What the values of a document are, at any depth. `items[].productId` is a field of each of the items. */
function* leavesOf(value: unknown, path: string, depth = 0): Generator<[string, unknown]> {
  const type = typeOf(value)
  if (depth < 6 && type === 'array' && (value as unknown[]).length) {
    for (const item of (value as unknown[]).slice(0, 20)) yield* leavesOf(item, `${path}[]`, depth + 1)
  } else if (depth < 6 && type === 'object' && (value as { _bsontype?: string })._bsontype !== 'DBRef' && Object.keys(value as object).length) {
    for (const [name, inner] of Object.entries(value as object)) {
      // A path could not tell these names from fields inside each other.
      if (name && !/[.[\]]|^\$/.test(name)) yield* leavesOf(inner, path ? `${path}.${name}` : name, depth + 1)
    }
  } else if (path) yield [path, value]
}
const plainPath = (path: string): string => path.replaceAll('[]', '')
const bare = (name: string): string => singularOf(name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z\d]+/g, '_')).replaceAll('_', '')

/** The names that a field may mean: `customerId`, `customer_ids`, `customer` and `customer._id` all mean customers. */
function meant(path: string): string[] {
  const parts = plainPath(path).split('.')
  const last = parts.at(-1)!
  const own = last === '_id' || last === 'id' ? (parts.at(-2) ?? '') : last.replace(/(?:_?ids?|_?refs?|Ids?|Refs?|ID)$/, '') || last
  return own ? [bare(own), bare(own.replace(/^.*[_](?=[^_]+$)/, '')), bare(/[A-Z][a-z\d]*$/.exec(own)?.[0] ?? own)] : []
}

interface Link { from: string; path: string; to: string }
/** Finds which fields hold the `_id` of a document elsewhere, and only believes it when such a document is there. */
async function linksOf(db: Db, names: string[], from: string, leaves: Map<string, unknown[]>, signal: AbortSignal): Promise<Link[]> {
  const out: Link[] = []
  for (const [path, all] of leaves) {
    if (path === '_id') continue
    const refs = all.filter((v): v is DBRef => (v as { _bsontype?: string } | null)?._bsontype === 'DBRef')
    if (refs.length) {
      if (names.includes(refs[0]!.collection)) out.push({ from, path, to: refs[0]!.collection })
      continue
    }
    const values = all.filter((v) => ['objectId', 'string', 'int', 'long', 'uuid'].includes(typeOf(v))).slice(0, VALUES)
    if (!values.length) continue
    const wanted = meant(path)
    const named = names.filter((n) => wanted.includes(bare(n)))
    const last = plainPath(path).split('.').at(-1)!
    const ids = typeOf(values[0]) === 'objectId' || typeOf(values[0]) === 'uuid'
    // A short number is the id of something in every collection, so then the name has to say which.
    const places = [...named, ...(ids && names.length <= EVERYWHERE ? names.filter((n) => !named.includes(n)) : []), ...(!ids && /^parent/i.test(last) ? [from] : [])]
    for (const to of places) {
      signal.throwIfAborted()
      if (!ids && !/(?:_?ids?|Ids?|ID|_?refs?|Refs?)$/.test(last) && typeOf(values[0]) !== 'string') continue
      const hit = await db.collection(to).findOne({ _id: { $in: values as never[] } }, { projection: { _id: 1 } }).catch(() => null)
      if (hit) { out.push({ from, path, to }); break }
    }
  }
  return out
}

const gather = (documents: Document[]): Map<string, unknown[]> => {
  const out = new Map<string, unknown[]>()
  for (const d of documents) for (const [path, value] of leavesOf(d, '')) { const at = out.get(path); if (at) at.push(value); else out.set(path, [value]) }
  return out
}
async function sampleOf(db: Db, name: string, size: number): Promise<Document[]> {
  const c = db.collection(name)
  const first = await c.find({}, READ_AS).limit(size).toArray()
  return first.length < size ? first : [...first, ...(await c.find({}, READ_AS).sort({ _id: -1 }).limit(Math.ceil(size / 2)).toArray())]
}

const MOST_DRAWN = 300
/** The fields of each collection, and the lines between them that a sample of the documents shows. */
export function mongoDiagram(session: MongoSession, schema: string): Promise<Diagram> {
  return session.whole(async (client, signal) => {
    const db = client.db(schema)
    const names = (await collectionsOf(db)).filter((c) => c.type !== 'view').map((c) => c.name)
    if (names.length > MOST_DRAWN) throw new DbError(`This database has ${names.length} collections, which is too many to draw.`)
    const tables: Diagram['tables'] = []
    const keys: DiagramKey[] = []
    let next = 0
    await Promise.all([0, 1, 2].map(async () => {
      while (next < names.length) {
        signal.throwIfAborted()
        const name = names[next++]!
        const documents = await sampleOf(db, name, SAMPLE)
        const fields = gatherFields(documents)
        const leaves = gather(documents)
        const links = await linksOf(db, names, name, leaves, signal)
        const columns = namesOf(fields).map((f) => ({ name: f, type: mainType(fields.get(f)!), primaryKey: f === '_id' }))
        // What is inside another field is only shown when a line starts there.
        for (const { path } of links) if (!fields.has(path)) columns.splice(columns.findIndex((c) => c.name === path.split(/[.[]/)[0]) + 1, 0, { name: path, type: typeOf(leaves.get(path)![0]), primaryKey: false })
        tables.push({ name, columns: columns.length ? columns : [{ name: '_id', type: 'objectId', primaryKey: true }] })
        for (const l of links) keys.push({ table: name, columns: [l.path], refTable: l.to, refColumns: ['_id'] })
      }
    }))
    return { tables: tables.sort((a, b) => a.name.localeCompare(b.name)), keys }
  })
}

/* Made-up documents */

/** Names of types as the makers know them. */
const AS_KNOWN: Record<string, string> = { long: 'bigint', date: 'datetime' }
const AS_BSON: Record<string, string> = { bigint: 'long', datetime: 'date' }

/** What the documents of a collection look like, as one column for every value in them. */
export function mongoTestContext(session: MongoSession, schema: string, table: string, all: boolean): Promise<TestDataContext> {
  return session.whole(async (client, signal) => {
    const db = client.db(schema)
    const every = await collectionsOf(db)
    const here = every.find((c) => c.name === table)
    if (!here || here.type === 'view') throw new DbError(`${table} no longer exists.`, { code: 'NOT_FOUND' })
    const documents = await sampleOf(db, table, 200)
    if (!documents.length) throw new DbError(`${table} has no documents yet, so nothing says what they should look like. Add one first.`)
    const leaves = gather(documents)
    /** How often each object is there, and each value in it. */
    const there = new Map<string, number>()
    const columns: TableColumn[] = []
    const enums: Record<string, string[]> = {}
    const lengths: Record<string, [number, number]> = {}
    for (const [path, values] of leaves) {
      const stats: FieldStats = { counts: new Map(), seen: values.length }
      for (const v of values) { const t = typeOf(v); if (t !== 'null') stats.counts.set(t, (stats.counts.get(t) ?? 0) + 1) }
      const type = mainType(stats)
      const nested = type === 'object' || type === 'array' || type === 'null'
      const column = mongoColumn(path, AS_KNOWN[type] ?? type, '')
      columns.push({ ...column, kind: nested ? 'other' : type === 'date' ? 'temporal' : type === 'long' ? 'number' : column.kind, generated: false, primaryKey: path === '_id', autoIncrement: path === '_id' && type === 'objectId' })
      const seen = new Set(values.filter((v) => typeof v === 'string') as string[])
      // A few words that come back all the time are a list to choose from, but not when they may be people.
      if (type === 'string' && path !== '_id' && !/name$|mail|phone|mobile|address|street|author|person|user|customer|contact|owner|employee/i.test(plainPath(path).split('.').at(-1)!) && seen.size <= 8 && values.length >= Math.max(5, seen.size * 4) && [...seen].every((v) => v && v.length <= 30)) enums[path] = [...seen]
    }
    for (const d of documents) {
      const measure = (value: unknown, path: string): void => {
        if (Array.isArray(value)) {
          const at = lengths[path]
          if (value.length) lengths[path] = at ? [Math.min(at[0], value.length), Math.max(at[1], value.length)] : [value.length, value.length]
          for (const v of value.slice(0, 20)) measure(v, `${path}[]`)
        } else if (typeOf(value) === 'object') {
          there.set(`${path}{}`, (there.get(`${path}{}`) ?? 0) + 1)
          for (const [k, v] of Object.entries(value as object)) {
            const own = path ? `${path}.${k}` : k
            if (v !== null && !(Array.isArray(v) && !v.length)) there.set(own, (there.get(own) ?? 0) + 1)
            measure(v, own)
          }
        }
      }
      measure(d, '')
    }
    for (const c of columns) {
      const path = c.name.replace(/(?:\[\])+$/, '')
      // Half of a place on a map, or an item without its number, would be a document that no program expects.
      if (c.kind !== 'other' && there.get(path) === there.get(`${path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : ''}{}`)) c.nullable = false
    }
    const foreignKeys: ForeignKey[] = []
    const links: string[][][] = []
    for (const { path, to } of await linksOf(db, every.filter((c) => c.type !== 'view').map((c) => c.name), table, leaves, signal)) {
      const type = AS_BSON[columns.find((c) => c.name === path)!.type] ?? columns.find((c) => c.name === path)!.type
      if (type === 'object') continue
      foreignKeys.push({ name: path, columns: [path], refSchema: schema, refTable: to, refColumns: ['_id'], onUpdate: '', onDelete: '' })
      links.push((await db.collection(to).find({}, { ...READ_AS, projection: { _id: 1 } }).limit(all ? 1000 : 50).toArray()).map((d) => [cellOf(d['_id'], type) as string]))
    }
    const taken: TestDataContext['taken'] = []
    const highest: Record<string, string> = {}
    for (const index of [{ key: { _id: 1 }, unique: true }, ...(await db.collection(table).listIndexes().toArray()).filter((i) => i['name'] !== '_id_')] as Document[]) {
      const names = Object.keys(index['key'] as Document).map((k) => columns.find((c) => plainPath(c.name) === k)?.name)
      if (!index['unique'] || names.some((n) => n === undefined || columns.find((c) => c.name === n)!.autoIncrement)) continue
      const own = names as string[]
      const only = columns.find((c) => c.name === own[0])!
      const projection = { _id: 0, ...Object.fromEntries(own.map((n) => [plainPath(n), 1])) }
      if (own.length === 1 && only.kind === 'number') {
        const [top] = await db.collection(table).find({ [plainPath(own[0]!)]: { $type: 'number' } }, { projection }).sort({ [plainPath(own[0]!)]: -1 }).limit(1).toArray()
        const value = top && gather([top]).get(own[0]!)?.at(-1)
        highest[own[0]!] = value === undefined ? '0' : String(value).replace(/\..*$/, '')
      }
      const rows: (string | null)[][] = []
      if (all) {
        for await (const d of db.collection(table).find({}, { ...READ_AS, projection }).limit(200_000)) {
          signal.throwIfAborted()
          const values = gather([d])
          rows.push(own.map((n) => { const v = values.get(n)?.[0]; const c = v === undefined ? null : cellOf(v, AS_BSON[columns.find((x) => x.name === n)!.type] ?? columns.find((x) => x.name === n)!.type); return typeof c === 'string' ? c : null }))
        }
      }
      taken.push({ columns: own, rows })
    }
    const detail: TableDetail = { schema, name: table, kind: 'table', columns, indexes: [], foreignKeys, referencedBy: [], rowKey: ['_id'] }
    return { detail, enums, links, taken, highest, json: [], lengths }
  })
}

type Node = { leaf: number; type: string } | { fields: Map<string, Node> } | { items: Node; path: string }
/** Puts the values together again as documents, with lists as long as those that are there. */
export function mongoTestRows(context: TestDataContext, plan: ColumnPlan[], count: number, next: () => number): { detail: TableDetail; columns: string[]; batches: AsyncIterable<(string | null)[][]> } {
  const maker = rowMaker(context, plan, 'mongodb', next)
  const root = { fields: new Map<string, Node>() }
  maker.columns.forEach((path, leaf) => {
    const known = context.detail.columns.find((c) => c.name === path)!.type
    let at: { fields: Map<string, Node> } = root
    const steps = path.split('.')
    let way = ''
    steps.forEach((step, i) => {
      const lists = /(?:\[\])*$/.exec(step)![0].length / 2
      const name = step.slice(0, step.length - lists * 2)
      way = way ? `${way}.${name}` : name
      const inner = (): Node => (i === steps.length - 1 ? { leaf, type: AS_BSON[known] ?? known } : { fields: new Map() })
      let node = at.fields.get(name)
      if (!node) {
        const paths = Array.from({ length: lists }, (_, n) => way + '[]'.repeat(n))
        node = paths.reduceRight<Node>((items, p) => ({ items, path: p }), inner())
        at.fields.set(name, node)
      }
      while ('items' in node) node = node.items
      way += '[]'.repeat(lists)
      if ('fields' in node) at = node
    })
  })
  const write = (node: Node, row: (string | null)[]): string | null => {
    if ('leaf' in node) return row[node.leaf] === null ? null : mongoLiteral(row[node.leaf]!, node.type)
    if ('items' in node) {
      const [least, most] = context.lengths?.[node.path] ?? [1, 3]
      const top = Math.max(least, Math.min(most, least + 4))
      const items = Array.from({ length: least + Math.floor(next() * (top - least + 1)) }, () => write(node.items, maker.row())).filter((t) => t !== null)
      return `[${items.join(', ')}]`
    }
    const entries = [...node.fields].flatMap(([name, inner]) => { const text = write(inner, row); return text === null ? [] : [`${mongoKey(name)}: ${text}`] })
    return entries.length ? `{ ${entries.join(', ')} }` : null
  }
  const top = [...root.fields]
  return {
    detail: { ...context.detail, columns: top.map(([name, node]) => mongoColumn(name, 'leaf' in node ? node.type : 'items' in node ? 'array' : 'object', '')) },
    columns: top.map(([name]) => name),
    batches: (async function* () {
      for (let done = 0; done < count; done += 500) {
        yield Array.from({ length: Math.min(500, count - done) }, () => {
          const row = maker.row()
          return top.map(([, node]) => ('leaf' in node ? row[node.leaf]! : write(node, row)))
        })
      }
    })(),
  }
}

/* Comparing documents */

/** Reads every field that a collection has, and not only those of a sample. */
export function mongoFields(session: MongoSession, schema: string, table: string, signal: AbortSignal): Promise<Map<string, FieldStats>> {
  return session.whole(async (client, stop) => {
    const fields = new Map<string, FieldStats>()
    for await (const d of client.db(schema).collection(table).find({}, READ_AS)) { signal.throwIfAborted(); stop.throwIfAborted(); gatherFields([d], fields) }
    return fields
  })
}
/** The documents as rows of these columns. */
export function mongoRows(session: MongoSession, schema: string, table: string, columns: { name: string; type: string }[], each: (rows: (string | null)[][]) => void, signal: AbortSignal): Promise<void> {
  /** Long values are cut for the screen, but have to be whole here. */
  const uncut = (value: unknown): string => (typeof value === 'string' ? value : ['object', 'array'].includes(typeOf(value)) ? jsonText(value) : shellText(value))
  return session.whole(async (client, stop) => {
    let batch: (string | null)[][] = []
    for await (const d of client.db(schema).collection(table).find({}, READ_AS)) {
      signal.throwIfAborted()
      stop.throwIfAborted()
      // A field that holds null is not the same as one that is not there.
      batch.push(rowOf(d, columns).map((cell, i) => (cell === null ? (Object.hasOwn(d, columns[i]!.name) ? 'EJSON(null)' : null) : typeof cell === 'string' ? cell : uncut(d[columns[i]!.name]))))
      if (batch.length >= 500) { each(batch); batch = [] }
    }
    if (batch.length) each(batch)
  })
}
