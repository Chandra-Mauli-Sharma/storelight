/** Reads the tables and the code of an Oracle schema, for comparing. */
import type { ColumnShape, PartShape, TableShape } from '../shared/compare'
import { codeId, type CodeKind, type CodeShape } from '../shared/compareCode'
import { namedUnit } from '../shared/oracle'
import { literal, qualified, quoteIdent } from '../shared/sql'
import { OWN, TYPE } from './oracle'

type Read = (sql: string) => Promise<(string | null)[][]>
const q = (name: string): string => quoteIdent(name, 'oracle')
const list = (names: string[]): string => names.map(q).join(', ')
const text = (value: string | null | undefined): string => (value ?? '').trim()

export async function oracleTables(read: Read, schema: string): Promise<TableShape[]> {
  const s = literal(schema, 'text', 'oracle')
  // Names of this schema are left out, so that the same thing in another one reads the same.
  const local = (sql: string): string => sql.replaceAll(`${q(schema)}.`, '')
  const tables = new Map<string, TableShape>()
  for (const [name, comment, parted, kept] of await read(
    `SELECT t.table_name, m.comments, CASE WHEN t.partitioned = 'YES' THEN 'partitioned' WHEN t.temporary = 'Y' THEN 'temporary' ELSE '' END, (SELECT COUNT(*) FROM all_mviews v WHERE v.owner = t.owner AND v.mview_name = t.table_name)
     FROM all_tables t LEFT JOIN all_tab_comments m ON m.owner = t.owner AND m.table_name = t.table_name
     WHERE t.owner = ${s} AND t.nested = 'NO' AND t.secondary = 'N' AND (t.iot_type IS NULL OR t.iot_type = 'IOT') AND ${OWN('t.table_name')} ORDER BY t.table_name`,
  )) if (kept === '0') tables.set(name!, { name: name!, columns: [], parts: [], options: comment ?? '', partition: parted ?? '' })

  const identities = new Map((await read(`SELECT table_name, column_name, generation_type FROM all_tab_identity_cols WHERE owner = ${s}`)).map((r) => [JSON.stringify([r[0], r[1]]), r[2]!]))
  for (const [table, name, type, nullable, value, onNull, virtual, comment] of await read(
    `SELECT c.table_name, c.column_name, ${TYPE}, c.nullable, c.data_default, c.default_on_null, c.virtual_column, m.comments
     FROM all_tab_cols c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name
     WHERE c.owner = ${s} AND c.hidden_column = 'NO' ORDER BY c.table_name, c.column_id`,
  )) {
    const way = identities.get(JSON.stringify([table, name]))
    const always = onNull === 'YES' ? ' ON NULL' : ''
    const identity = way ? `${way}${way === 'ALWAYS' ? '' : always}` : ''
    // The server says so of XML too, which only has a hidden column behind it.
    const generated = virtual === 'YES' && text(value) !== ''
    const start = !way && !generated && text(value) && !/^null$/i.test(text(value)) ? `DEFAULT${always} ${local(text(value))}` : ''
    const about = { type: local(type!), notNull: nullable === 'N', default: start, identity, computed: generated ? local(text(value)) : '', comment: comment ?? '' }
    const column: ColumnShape = {
      name: name!, ora: about,
      sql: generated ? `GENERATED ALWAYS AS (${about.computed})` : [about.type, identity ? `GENERATED ${identity} AS IDENTITY` : start, about.notNull && 'NOT NULL'].filter(Boolean).join(' '),
    }
    tables.get(table!)?.columns.push(column)
  }

  const members = Map.groupBy(await read(`SELECT constraint_name, column_name FROM all_cons_columns WHERE owner = ${s} ORDER BY constraint_name, position`), (r) => r[0]!)
  const columnsOf = (name: string): string[] => (members.get(name) ?? []).map((r) => r[1]!)
  const owned = new Set<string>()
  for (const [table, name, type, condition, made, index, rule, status, deferrable, deferred, checked, there, points, refs] of await read(
    `SELECT c.table_name, c.constraint_name, c.constraint_type, c.search_condition, c.generated, c.index_name, c.delete_rule, c.status, c.deferrable, c.deferred, c.validated, r.owner, r.table_name,
       (SELECT LISTAGG('"' || x.column_name || '"', ', ') WITHIN GROUP (ORDER BY x.position) FROM all_cons_columns x WHERE x.owner = r.owner AND x.constraint_name = r.constraint_name)
     FROM all_constraints c LEFT JOIN all_constraints r ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name
     WHERE c.owner = ${s} AND c.constraint_type IN ('P', 'U', 'R', 'C') ORDER BY c.table_name, DECODE(c.constraint_type, 'P', 0, 'U', 1, 'C', 2, 3), c.constraint_name`,
  )) {
    if (index) owned.add(index)
    const auto = made === 'GENERATED NAME'
    const columns = columnsOf(name!)
    // The server keeps NOT NULL as a check too.
    if (type === 'C' && columns.length === 1 && text(condition) === `${q(columns[0]!)} IS NOT NULL`) continue
    const rest = `${deferrable === 'DEFERRABLE' ? ` DEFERRABLE${deferred === 'DEFERRED' ? ' INITIALLY DEFERRED' : ''}` : ''}${status === 'DISABLED' ? ' DISABLE' : checked === 'NOT VALIDATED' ? ' ENABLE NOVALIDATE' : ''}`
    const part: PartShape = type === 'R'
      ? { kind: 'foreign', name: name!, sql: `FOREIGN KEY (${list(columns)}) REFERENCES ${there === schema ? '' : `${q(there ?? '')}.`}${q(points ?? '')} (${refs})${rule === 'NO ACTION' ? '' : ` ON DELETE ${rule}`}${rest}` }
      : { kind: type === 'P' ? 'primary' : 'constraint', name: name!, sql: `${type === 'P' ? `PRIMARY KEY (${list(columns)})` : type === 'U' ? `UNIQUE (${list(columns)})` : `CHECK (${local(text(condition))})`}${rest}` }
    // The other table can be anywhere, so its place is kept apart.
    if (type === 'R' && there === schema) { const at = part.sql.indexOf(' REFERENCES ') + 12; part.local = [part.sql.slice(0, at), part.sql.slice(at)]; part.to = points! }
    tables.get(table!)?.parts.push({ ...part, ...(auto ? { auto } : {}) })
  }

  const expressions = new Map((await read(`SELECT index_name, column_position, column_expression FROM all_ind_expressions WHERE index_owner = ${s}`)).map((r) => [`${r[0]}/${r[1]}`, text(r[2])]))
  const rows = await read(
    `SELECT i.table_name, i.index_name, i.uniqueness, i.index_type, c.column_name, c.descend, c.column_position, i.generated FROM all_indexes i JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name
     WHERE i.owner = ${s} AND i.table_owner = ${s} AND i.index_type IN ('NORMAL', 'BITMAP', 'FUNCTION-BASED NORMAL', 'FUNCTION-BASED BITMAP', 'NORMAL/REV') ORDER BY i.table_name, i.index_name, c.column_position`,
  )
  for (const [name, columns] of Map.groupBy(rows, (r) => r[1]!)) {
    if (owned.has(name)) continue
    const [table, , unique, type, , , , made] = columns[0]!
    const what = columns.map((c) => `${local(expressions.get(`${name}/${c[6]}`) ?? q(c[4]!))}${c[5] === 'DESC' ? ' DESC' : ''}`).join(', ')
    tables.get(table!)?.parts.push({ kind: 'index', name, sql: `(${what})${type === 'NORMAL/REV' ? ' REVERSE' : ''}`, options: unique === 'UNIQUE' ? 'UNIQUE ' : /BITMAP/.test(type!) ? 'BITMAP ' : '', ...(made === 'Y' ? { auto: true } : {}) })
  }
  return [...tables.values()]
}

export async function oracleCode(read: Read, schema: string): Promise<(Omit<CodeShape, 'parts'> & { sql: string | null })[]> {
  const s = literal(schema, 'text', 'oracle')
  const kinds = `('FUNCTION', 'PROCEDURE', 'PACKAGE', 'PACKAGE BODY', 'TRIGGER')`
  const needs = Map.groupBy(await read(
    `SELECT DISTINCT type, name, referenced_type, referenced_name FROM all_dependencies WHERE owner = ${s} AND referenced_owner = ${s} AND type IN ('VIEW', 'FUNCTION', 'PROCEDURE', 'PACKAGE', 'PACKAGE BODY', 'TRIGGER') AND referenced_type IN ('TABLE', 'VIEW', 'FUNCTION', 'PROCEDURE', 'PACKAGE')`,
  ), (r) => `${r[0]!.toLowerCase().replace(' body', '')}/${r[1]}`)
  const needed = (kind: CodeKind, name: string): string[] => {
    const id = codeId({ kind, name }, 'oracle')
    return [...new Set((needs.get(`${kind}/${name}`) ?? []).map((r) => codeId({ kind: r[2]!.toLowerCase(), name: r[3]! }, 'oracle')))].filter((n) => n !== id)
  }
  const columns = Map.groupBy(await read(`SELECT c.table_name, c.column_name FROM all_tab_cols c JOIN all_views v ON v.owner = c.owner AND v.view_name = c.table_name WHERE c.owner = ${s} AND c.hidden_column = 'NO' ORDER BY c.table_name, c.column_id`), (r) => r[0]!)
  const out: (Omit<CodeShape, 'parts'> & { sql: string | null })[] = (await read(`SELECT v.view_name, v.text, v.read_only, v.bequeath, (SELECT COUNT(*) FROM all_constraints c WHERE c.owner = v.owner AND c.table_name = v.view_name AND c.constraint_type = 'V') FROM all_views v WHERE v.owner = ${s} AND ${OWN('v.view_name')} ORDER BY v.view_name`)).map(([name, sql, fixed, rights, checked]) => ({
    kind: 'view', name: name!, form: '', needs: needed('view', name!),
    sql: !sql ? null : `CREATE OR REPLACE VIEW ${qualified(schema, name!, 'oracle')} (${list((columns.get(name!) ?? []).map((c) => c[1]!))})${rights === 'CURRENT_USER' ? ' BEQUEATH CURRENT_USER' : ''} AS\n${sql.trim()}${/\bWITH\s+(?:READ\s+ONLY|CHECK\s+OPTION)\b[^()]*$/i.test(sql) ? '' : fixed === 'Y' ? '\nWITH READ ONLY' : checked === '0' ? '' : '\nWITH CHECK OPTION'}`,
  }))
  const onTable = new Map((await read(`SELECT trigger_name, table_name FROM all_triggers WHERE owner = ${s}`)).map((r) => [r[0]!, r[1] ?? '']))
  const units = Map.groupBy(await read(`SELECT type, name, text FROM all_source WHERE owner = ${s} AND type IN ${kinds} AND ${OWN('name')} ORDER BY name, type, line`), (r) => `${r[0]}/${r[1]}`)
  for (const [key, lines] of units) {
    const [type, name] = [lines[0]![0]!, lines[0]![1]!]
    if (type === 'PACKAGE BODY') continue
    const kind = type.toLowerCase() as CodeKind
    const sourceOf = (rows: (string | null)[][] | undefined): string | null | undefined => {
      if (!rows) return undefined
      const source = rows.map((l) => l[2] ?? '').join('').trim()
      return /\bwrapped\b/i.test(source.slice(0, 300)) ? null : namedUnit(source, schema, name)
    }
    const own = sourceOf(units.get(key))
    const body = kind === 'package' ? sourceOf(units.get(`PACKAGE BODY/${name}`)) : undefined
    out.push({ kind, name, form: '', needs: needed(kind, name), sql: !own || body === null ? null : body ? `${own}\n/\n${body}` : own, ...(kind === 'trigger' ? { table: onTable.get(name) ?? '' } : {}) })
  }
  return out
}
