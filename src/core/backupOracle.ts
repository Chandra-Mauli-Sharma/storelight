/** Writes an Oracle schema as a SQL script that builds it again, in a schema of any name. */
import { compareSchemas, type ColumnShape, type PartShape, type TableShape } from '../shared/compare'
import { unitOf } from '../shared/oracle'
import { literal, qualified, quoteIdent, splitStatements } from '../shared/sql'
import type { BackupSink } from './backup'
import type { DbSession } from './driver'
import { DbError } from './errors'
import { OWN } from './oracle'
import { readShape } from './shape'

type Row = (string | null)[]
const q = (name: string): string => quoteIdent(name, 'oracle')
const text = (value: string): string => literal(value, 'text', 'oracle')
/** Stands for the schema while statements are made, and is taken out again, so that the script fits any schema. */
const HERE = 'STORELIGHT$HERE$'
const freed = (sql: string): string => sql.replaceAll(`${q(HERE)}.`, '')
/** What the script has a way to make. */
const KNOWN = "('TABLE', 'VIEW', 'SEQUENCE', 'SYNONYM', 'PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY', 'TRIGGER')"
const MAX_ROWS = 100
const MAX_INSERT = 500_000
/** A longer value than this is put together piece by piece, in a block of its own. */
const MAX_INLINE = 40_000

/** Text in pieces, each short enough for one literal. Never cut between the two halves of one character. */
function* pieces(value: string, size: number): Generator<string> {
  for (let i = 0; i < value.length;) {
    let end = Math.min(i + size, value.length)
    if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--
    yield value.slice(i, end)
    i = end
  }
}
/** The national character set can hold more than that of the database, so other letters are written as their numbers. */
const national = (value: string): string => (/^[\x01-\x7f]*$/.test(value) ? `N${text(value)}` : `UNISTR('${[...value.replaceAll('\\', '\\005C').replaceAll("'", "''")].map((c) => (c > '\x7f' || c === '\0' ? c.split('').map((u) => `\\${u.charCodeAt(0).toString(16).padStart(4, '0')}`).join('') : c)).join('')}')`)
const large = (value: string, wide: boolean): string => (value ? [...pieces(value, wide ? 700 : 1300)].map((p) => (wide ? `TO_NCLOB(${national(p)})` : `TO_CLOB(${text(p)})`)).join(' || ') : 'EMPTY_CLOB()')

type Writer = (value: string | null) => string
/** How values of a type are written. In one statement, every row has to give the same type. */
const WRITERS: [RegExp, Writer][] = [
  [/^(?:number|integer|float)\b/, (v) => v ?? 'NULL'],
  [/^binary_/, (v) => (v === null ? 'NULL' : /^nan$/i.test(v) ? 'BINARY_DOUBLE_NAN' : /inf/i.test(v) ? `${v.startsWith('-') ? '-' : ''}BINARY_DOUBLE_INFINITY` : `${v}d`)],
  [/^(?:varchar2|char|rowid|urowid)\b/, (v) => (v === null ? 'NULL' : text(v))],
  [/^(?:nvarchar2|nchar)\b/, (v) => (v === null ? 'NULL' : national(v))],
  [/^clob$/, (v) => (v === null ? 'TO_CLOB(NULL)' : large(v, false))],
  [/^nclob$/, (v) => (v === null ? 'TO_NCLOB(NULL)' : v ? large(v, true) : 'TO_NCLOB(EMPTY_CLOB())')],
  [/^blob$/, (v) => (v === null ? 'TO_BLOB(NULL)' : v === '0x' ? 'EMPTY_BLOB()' : `TO_BLOB(HEXTORAW('${v.slice(2)}'))`)],
  [/^raw\b/, (v) => (v === null ? 'NULL' : `HEXTORAW('${v.slice(2)}')`)],
  [/^date$/, (v) => (v === null ? 'NULL' : `TO_DATE('${v}', '${v.startsWith('-') ? 'S' : ''}YYYY-MM-DD HH24:MI:SS')`)],
  [/^timestamp/, (v) => (v === null ? 'NULL' : `TIMESTAMP '${v}'`)],
  [/^interval day/, (v) => (v === null ? 'NULL' : `TO_DSINTERVAL('${v}')`)],
  [/^interval year/, (v) => (v === null ? 'NULL' : `TO_YMINTERVAL('${v}')`)],
  [/^boolean$/, (v) => (v === null ? 'NULL' : v.toUpperCase())],
  [/^json$/, (v) => (v === null ? 'NULL' : `JSON(${large(v, false)})`)],
  [/^xmltype$/, (v) => (v === null ? 'NULL' : `XMLTYPE(${large(v, false)})`)],
]
const writerOf = (c: ColumnShape): Writer | undefined => WRITERS.find(([type]) => type.test(c.ora!.type))?.[1]

/** Turned into bytes where it stands, each piece would take the server seconds. */
const BYTES = '  PROCEDURE put (b IN OUT NOCOPY BLOB, hex VARCHAR2) IS BEGIN DBMS_LOB.WRITEAPPEND(b, LENGTH(hex) / 2, HEXTORAW(hex)); END;\n'
const LARGE = /^(?:n?clob|blob|json|xmltype)$/
const isLong = (value: string | null, { type }: { type: string }): boolean => value !== null && LARGE.test(type) && value.length > (type === 'blob' ? 4002 : MAX_INLINE)
/** The server takes very long to read one large block, but not many smaller ones. */
const MAX_BLOCK = 1_000_000

/** One row with values that are too long for an ordinary statement. What does not fit in the first block is added to the row by more of them. */
function* longRow(table: string, columns: ColumnShape[], row: Row, whole: boolean): Generator<string> {
  const declared: string[] = []
  const steps: string[] = []
  const later: { column: string; kind: string; steps: string[] }[] = []
  let size = 0
  const values = row.map((v, i) => {
    const { type } = columns[i]!.ora!
    if (v === null || !isLong(v, { type })) return writerOf(columns[i]!)!(v)
    const kind = type === 'blob' ? 'BLOB' : type === 'nclob' ? 'NCLOB' : 'CLOB'
    declared.push(`  v${i} ${kind};\n`)
    steps.push(`  DBMS_LOB.CREATETEMPORARY(v${i}, TRUE);\n`)
    // These two are only made when all of their text is there.
    const once = whole || type === 'json' || type === 'xmltype'
    const add = (sql: (name: string) => string): void => {
      size += sql('').length
      if (once || size <= MAX_BLOCK) return void steps.push(sql(`v${i}`))
      const last = later.at(-1)
      if (last?.column === columns[i]!.name && last.steps.reduce((n, s) => n + s.length, 0) < MAX_BLOCK) last.steps.push(sql('v'))
      else later.push({ column: columns[i]!.name, kind, steps: [sql('v')] })
    }
    if (kind === 'BLOB') for (const hex of pieces(v.slice(2), 32_000)) add((name) => `  put(${name}, '${hex}');\n`)
    else for (const p of pieces(v, kind === 'NCLOB' ? 1500 : 8000)) add((name) => `  DBMS_LOB.APPEND(${name}, TO_${kind}(${kind === 'NCLOB' ? national(p) : text(p)}));\n`)
    return type === 'json' || type === 'xmltype' ? `${type.toUpperCase()}(v${i})` : `v${i}`
  })
  const helper = declared.some((d) => d.endsWith(' BLOB;\n')) ? BYTES : ''
  const insert = `  INSERT INTO ${table} (${columns.map((c) => q(c.name)).join(', ')}) VALUES (${values.join(', ')})`
  if (!later.length) return void (yield `DECLARE\n${declared.join('')}${helper}BEGIN\n${steps.join('')}${insert};\nEND;\n/`)
  // The session remembers which row it was, from one block to the next.
  yield `DECLARE\n${declared.join('')}  r ROWID;\n${helper}BEGIN\n${steps.join('')}${insert} RETURNING ROWID INTO r;\n  DBMS_APPLICATION_INFO.SET_CLIENT_INFO(ROWIDTOCHAR(r));\nEND;\n/`
  for (const part of later) yield `DECLARE\n  v ${part.kind};\n${part.kind === 'BLOB' ? BYTES : ''}BEGIN\n  SELECT ${q(part.column)} INTO v FROM ${table} WHERE ROWID = CHARTOROWID(SYS_CONTEXT('USERENV', 'CLIENT_INFO')) FOR UPDATE;\n${part.steps.join('')}END;\n/`
}

/** The end of a statement about a sequence. It goes on with the number that comes next. */
function counting([next, step, low, high, cycle, cache, order]: Row): string {
  const within = BigInt(next!) >= BigInt(low!) && BigInt(next!) <= BigInt(high!) ? next! : BigInt(step!) > 0n ? low! : high!
  return `START WITH ${within} INCREMENT BY ${step} MINVALUE ${low} MAXVALUE ${high}${cycle === 'Y' ? ' CYCLE' : ''}${cache === '0' ? ' NOCACHE' : ` CACHE ${cache}`}${order === 'Y' ? ' ORDER' : ''}`
}

export async function backupOracle(session: DbSession, schema: string, sink: BackupSink, signal: AbortSignal): Promise<number> {
  const s = text(schema)
  const rows = async (sql: string): Promise<Row[]> => {
    signal.throwIfAborted()
    const [set] = await session.execute(sql, { maxRows: 1_000_000 })
    if (set?.truncated || set?.rows.some((r) => r.some((c) => c !== null && typeof c !== 'string'))) throw new DbError('This schema has too many objects to back up here.')
    return (set?.rows ?? []) as Row[]
  }
  const w = (sql: string): Promise<void> => sink.write(`${sql}\n`)
  const refuse = (what: string): never => { throw new DbError(`This backup would leave out ${what}, so nothing was saved. Use Oracle's own Data Pump (expdp) for this schema.`) }

  // The server lists only what an account may use, and says nothing about the rest.
  const [who] = await rows("SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') FROM DUAL")
  const own = who![0] === schema
  if (!own) {
    const partial = (): never => { throw new DbError(`Your account may not see everything in ${schema}, so a backup could be incomplete and nothing was saved. Connect as ${schema}, or as an administrator.`) }
    const same = await rows(`SELECT (SELECT COUNT(*) FROM dba_objects WHERE owner = ${s} AND object_type IN ${KNOWN}) - (SELECT COUNT(*) FROM all_objects WHERE owner = ${s} AND object_type IN ${KNOWN}), (SELECT COUNT(*) FROM dba_source WHERE owner = ${s}) - (SELECT COUNT(*) FROM all_source WHERE owner = ${s}) FROM DUAL`).catch(partial)
    if (same[0]![0] !== '0' || same[0]![1] !== '0') partial()
  }
  const [unable] = await rows(`SELECT what FROM (
    SELECT 'the ' || LOWER(object_type) || ' ' || object_name AS what FROM ${own ? 'all' : 'dba'}_objects WHERE owner = ${s} AND secondary = 'N' AND object_name NOT LIKE 'BIN$%' AND object_name NOT LIKE 'SYS\\_PLSQL\\_%' ESCAPE '\\'
      AND object_type NOT IN ('INDEX', 'LOB') AND object_type NOT IN ${KNOWN}
    UNION ALL SELECT 'the link to another database ' || db_link FROM all_db_links WHERE owner = ${s}
    UNION ALL SELECT 'the external table ' || table_name FROM all_external_tables WHERE owner = ${s}
    UNION ALL SELECT 'the index ' || index_name || ' of the kind ' || LOWER(index_type) FROM all_indexes WHERE owner = ${s} AND ${OWN('table_name')} AND index_type NOT IN ('NORMAL', 'BITMAP', 'FUNCTION-BASED NORMAL', 'FUNCTION-BASED BITMAP', 'NORMAL/REV', 'LOB', 'IOT - TOP')
    UNION ALL SELECT 'the invisible column ' || table_name || '.' || column_name FROM all_tab_cols WHERE owner = ${s} AND hidden_column = 'YES' AND user_generated = 'YES' AND ${OWN('table_name')}
    UNION ALL SELECT 'rows of ' || object_name || ' that a security policy may hide' FROM all_policies WHERE object_owner = ${s} AND enable = 'YES' AND sel = 'YES'
    UNION ALL SELECT 'the trigger ' || trigger_name || ' on the whole ' || LOWER(TRIM(base_object_type)) FROM all_triggers WHERE owner = ${s} AND (base_object_type LIKE 'SCHEMA%' OR base_object_type LIKE 'DATABASE%')
  ) WHERE ROWNUM = 1`)
  if (unable) refuse(unable[0]!)

  const shape = await readShape(session, 'oracle', schema, true)
  const stored = (t: TableShape): ColumnShape[] => t.columns.filter((c) => !c.ora!.computed)
  const partial = shape.code!.find((c) => !c.parts)
  if (partial) throw new DbError(`The code of ${partial.name} is hidden or your account may not read it, so this backup would be incomplete. Nothing was saved.`)
  for (const t of shape.tables) {
    if (t.partition === 'partitioned') refuse(`the partitions of ${t.name}`)
    for (const c of t.columns) if (!writerOf(c) || (c.ora!.computed && /^xmltype$/.test(c.ora!.type))) refuse(`the values of ${t.name}.${c.name}, which are of the type ${c.ora!.type}`)
  }
  const code = compareSchemas({ ...shape }, { flavor: shape.flavor, enums: [], tables: [], schema: HERE, code: [] }).filter((d) => d.kind !== 'table')
  // Unlike a comparison, this never replaces what is already there.
  const make = (sql: string): string => {
    const made = freed(sql).trimEnd().replace(/^CREATE OR REPLACE VIEW /, 'CREATE FORCE VIEW ').replace(/^CREATE OR REPLACE /, 'CREATE ').replace(/\n\/\nCREATE OR REPLACE (PACKAGE\s+BODY )/, '\n/\nCREATE $1')
    const ended = `${made}${unitOf(made) ? '\n/' : ';'}`
    if (splitStatements(ended, 'oracle').length !== (/^CREATE \w* ?PACKAGE/.test(made) && /\n\/\nCREATE /.test(made) ? 2 : 1)) throw new DbError(`${unitOf(made)?.name ?? 'A view'} has a line that would cut the backup file in two there. Nothing was saved.`)
    return `${ended}\n`
  }
  const early = code.flatMap((d) => d.first).map(make)
  const late = code.flatMap((d) => d.code ?? []).map(make)

  const about = new Map((await rows(`SELECT table_name, iot_type, duration, read_only FROM all_tables WHERE owner = ${s}`)).map((r) => [r[0]!, r]))
  const counters = 'g.last_number, g.increment_by, g.min_value, g.max_value, g.cycle_flag, g.cache_size, g.order_flag'
  const identities = new Map((await rows(`SELECT i.table_name, i.column_name, ${counters} FROM all_tab_identity_cols i JOIN all_sequences g ON g.sequence_owner = i.owner AND g.sequence_name = i.sequence_name WHERE i.owner = ${s}`)).map((r) => [JSON.stringify(r.slice(0, 2)), counting(r.slice(2))]))
  const sequences = await rows(`SELECT g.sequence_name, ${counters} FROM all_sequences g WHERE g.sequence_owner = ${s} AND g.sequence_name NOT IN (SELECT sequence_name FROM all_tab_identity_cols WHERE owner = ${s}) ORDER BY 1`)
  const synonyms = await rows(`SELECT synonym_name, table_owner, table_name, db_link FROM all_synonyms WHERE owner = ${s} ORDER BY 1`)
  const comments = await rows(`SELECT c.table_name, NULL, c.comments FROM all_tab_comments c WHERE c.owner = ${s} AND c.table_type = 'VIEW' AND c.comments IS NOT NULL
    UNION ALL SELECT c.table_name, c.column_name, c.comments FROM all_col_comments c JOIN all_views v ON v.owner = c.owner AND v.view_name = c.table_name WHERE c.owner = ${s} AND c.comments IS NOT NULL`)
  const asleep = await rows(`SELECT trigger_name FROM all_triggers WHERE owner = ${s} AND status = 'DISABLED' ORDER BY 1`)

  await w(`-- Storelight backup of ${schema.replace(/\s+/g, ' ')}, ${new Date().toISOString()}
-- Restore it into an empty schema. No schema is named here, so it can be another one.
`)
  for (const [name, ...counter] of sequences) await w(`CREATE SEQUENCE ${q(name!)} ${counting(counter)};`)
  for (const [name, owner, target, link] of synonyms) await w(`CREATE SYNONYM ${q(name!)} FOR ${owner && owner !== schema ? `${q(owner)}.` : ''}${q(target!)}${link ? `@${link}` : ''};`)
  for (const sql of early) await w(sql)

  const isKey = (p: PartShape): boolean => p.kind === 'primary'
  const named = (p: PartShape): string => `${p.auto ? '' : `CONSTRAINT ${q(p.name)} `}${p.local ? p.local.join('') : p.sql}`
  const organized = (t: TableShape): boolean => about.get(t.name)?.[1] === 'IOT'
  for (const t of shape.tables) {
    const lines = [
      ...t.columns.map((c) => `${q(c.name)} ${c.ora!.identity ? `${c.ora!.type} GENERATED BY DEFAULT AS IDENTITY` : c.sql}`),
      // Such a table is its key, so it cannot be without one for a moment.
      ...(organized(t) ? t.parts.filter(isKey).map(named) : []),
    ]
    const passing = t.partition === 'temporary'
    await w(`CREATE ${passing ? 'GLOBAL TEMPORARY ' : ''}TABLE ${q(t.name)} (\n  ${lines.join(',\n  ')}\n)${organized(t) ? ' ORGANIZATION INDEX' : ''}${passing ? ` ON COMMIT ${about.get(t.name)?.[2] === 'SYS$SESSION' ? 'PRESERVE' : 'DELETE'} ROWS` : ''};\n`)
  }

  // Every table is read as it was at this moment, while others go on writing.
  await session.execute('START TRANSACTION READ ONLY', { maxRows: 0 })
  let total = 0
  for (const t of shape.tables) {
    if (t.partition === 'temporary') continue
    const columns = stored(t)
    const writers = columns.map((c) => writerOf(c)!)
    const names = columns.map((c) => q(c.name)).join(', ')
    // A missing XML document has no type that the others could share.
    const most = columns.some((c) => c.ora!.type === 'xmltype') ? 1 : MAX_ROWS
    let part: string[] = []
    let size = 0
    const flush = async (): Promise<void> => {
      if (part.length) await w(`INSERT INTO ${q(t.name)} (${names})\n${part.length === 1 ? `VALUES (${part[0]})` : part.map((p) => `SELECT ${p} FROM DUAL`).join(' UNION ALL\n')};`)
      part = []
      size = 0
    }
    await session.stream(`SELECT ${names} FROM ${qualified(schema, t.name, 'oracle')}`, {
      columns: () => {},
      rows: async (all) => {
        for (const row of all as Row[]) {
          if (row.some((v, i) => isLong(v, columns[i]!.ora!))) {
            await flush()
            for (const block of longRow(q(t.name), columns, row, organized(t))) await w(block)
            continue
          }
          const line = row.map((v, i) => writers[i]!(v)).join(', ')
          if (size + line.length > MAX_INSERT) await flush()
          part.push(line)
          size += line.length
          if (part.length >= most) await flush()
        }
        total += all.length
        sink.progress(total, t.name)
      },
    }, signal)
    await flush()
  }
  await session.execute('ROLLBACK', { maxRows: 0 })

  await w('')
  for (const t of shape.tables) {
    const table = q(t.name)
    for (const c of t.columns) if (c.ora!.identity) await w(`ALTER TABLE ${table} MODIFY (${q(c.name)} GENERATED ${c.ora!.identity} AS IDENTITY (${identities.get(JSON.stringify([t.name, c.name]))}));`)
    for (const p of t.parts) if (p.kind !== 'foreign' && p.kind !== 'index' && !(organized(t) && isKey(p))) await w(`ALTER TABLE ${table} ADD ${named(p)};`)
    for (const p of t.parts) if (p.kind === 'index') await w(`CREATE ${p.options ?? ''}INDEX ${q(p.name)} ON ${table} ${p.sql};`)
    if (t.options) await w(`COMMENT ON TABLE ${table} IS ${text(t.options)};`)
    for (const c of t.columns) if (c.ora!.comment) await w(`COMMENT ON COLUMN ${table}.${q(c.name)} IS ${text(c.ora!.comment)};`)
  }
  for (const t of shape.tables) for (const p of t.parts) if (p.kind === 'foreign') await w(`ALTER TABLE ${q(t.name)} ADD ${named(p)};`)
  await w('')
  // Triggers come last of all, so that filling the tables does not set them off.
  for (const sql of late) await w(sql)
  for (const [table, column, comment] of comments) await w(`COMMENT ON ${column ? 'COLUMN' : 'TABLE'} ${q(table!)}${column ? `.${q(column)}` : ''} IS ${text(comment!)};`)
  for (const [name] of asleep) await w(`ALTER TRIGGER ${q(name!)} DISABLE;`)
  for (const t of shape.tables) if (about.get(t.name)?.[3] === 'YES') await w(`ALTER TABLE ${q(t.name)} READ ONLY;`)
  await w('-- End of backup')
  return total
}
