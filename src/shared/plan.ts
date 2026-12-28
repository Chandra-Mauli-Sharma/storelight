import { databricksPlan } from './databricks'
import { db2Plan } from './db2'
import { hanaPlan } from './hana'
import { redshiftPlan } from './redshift'
import { spannerPlan, type SpannerNode } from './spanner'
import { trinoPlan } from './trino'
/** Reads the query plans of each server into one shape. */
export interface PlanNode {
  title: string
  detail: string
  /** The planner's guess, and what really happened when the statement was run. */
  estimatedRows: number | null
  actualRows: number | null
  /** Milliseconds for this step and everything below it. */
  ms: number | null
  cost: number | null
  /** Reads a whole table. */
  fullScan: boolean
  /** What to do about reading everything, where an index is not the answer. */
  advice?: string
  children: PlanNode[]
}
/** `table` is the plain EXPLAIN of MySQL before 8.0.18. */
export type PlanStyle = 'postgres' | 'mysql' | 'mariadb' | 'table' | 'sqlite' | 'mssql' | 'clickhouse' | 'duckdb' | 'oracle' | 'bigquery' | 'snowflake' | 'trino' | 'neo4j' | 'spanner' | 'redshift' | 'databricks' | 'hana' | 'db2'

export function planStyle(flavor: string, version: string): PlanStyle {
  if (flavor === 'PostgreSQL') return 'postgres'
  if (flavor === 'SQLite') return 'sqlite'
  if (flavor === 'ClickHouse') return 'clickhouse'
  if (flavor === 'DuckDB') return 'duckdb'
  if (flavor === 'SQL Server') return 'mssql'
  if (flavor === 'Oracle') return 'oracle'
  if (flavor === 'BigQuery') return 'bigquery'
  if (flavor === 'Spanner') return 'spanner'
  if (flavor === 'Databricks') return 'databricks'
  if (flavor === 'SAP HANA') return 'hana'
  if (flavor === 'Db2') return 'db2'
  if (flavor === 'Redshift') return 'redshift'
  if (flavor === 'Snowflake') return 'snowflake'
  if (flavor === 'Trino') return 'trino'
  if (flavor === 'Neo4j') return 'neo4j'
  if (flavor === 'MariaDB') return 'mariadb'
  const [major = 0, minor = 0, patch = 0] = version.split(/[^\d]+/).map(Number)
  return major > 8 || (major === 8 && (minor > 0 || patch >= 18)) ? 'mysql' : 'table'
}

export function explainSql(sql: string, style: PlanStyle, analyze: boolean): string {
  if (style === 'postgres') return `EXPLAIN (FORMAT JSON${analyze ? ', ANALYZE, BUFFERS' : ''}) ${sql}`
  if (style === 'duckdb') return `EXPLAIN (${analyze ? 'ANALYZE, ' : ''}FORMAT json) ${sql}`
  if (style === 'clickhouse') return `EXPLAIN PLAN json = 1, indexes = 1 ${sql}`
  // Not real T-SQL. The connection turns it into the settings that show a plan.
  if (style === 'mssql') return `EXPLAIN ${analyze ? 'ANALYZE ' : ''}${sql}`
  // BigQuery has no EXPLAIN. The connection asks what the query would read, and for the stages when it was run.
  if (style === 'bigquery' || style === 'spanner') return `EXPLAIN ${analyze ? 'ANALYZE ' : ''}${sql}`
  // It cannot measure a query while running it.
  if (style === 'trino') return `EXPLAIN (TYPE LOGICAL, FORMAT JSON) ${sql}`
  if (style === 'neo4j') return `${analyze ? 'PROFILE' : 'EXPLAIN'} ${sql}`
  if (style === 'snowflake') return `EXPLAIN USING TABULAR ${sql}`
  // The connection has the plan written to a table and reads it from there.
  if (style === 'oracle' || style === 'hana' || style === 'db2') return `EXPLAIN ${sql}`
  if (style === 'sqlite') return `EXPLAIN QUERY PLAN ${sql}`
  if (style === 'mysql') return analyze ? `EXPLAIN ANALYZE ${sql}` : `EXPLAIN FORMAT=TREE ${sql}`
  return analyze && style === 'mariadb' ? `ANALYZE ${sql}` : `EXPLAIN ${sql}`
}

const number = (value: unknown): number | null => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value))

interface PostgresPlan extends Record<string, unknown> { Plans?: PostgresPlan[] }
function fromPostgres(p: PostgresPlan, processes = 1): PlanNode {
  const loops = number(p['Actual Loops']) ?? 1
  // Parallel processes each count as a loop, but their time passes together.
  const below = String(p['Node Type']).startsWith('Gather') ? (number(p['Workers Launched']) ?? 0) + 1 : processes
  const text = (key: string, label = ''): string => (p[key] === undefined ? '' : `${label}${Array.isArray(p[key]) ? (p[key] as string[]).join(', ') : String(p[key])}`)
  const on = p['Relation Name'] ? ` on ${text('Relation Name')}${p['Alias'] && p['Alias'] !== p['Relation Name'] ? ` ${text('Alias')}` : ''}` : ''
  const actual = number(p['Actual Rows'])
  const ms = number(p['Actual Total Time'])
  return {
    title: `${text('Join Type') && p['Join Type'] !== 'Inner' ? `${text('Join Type')} ` : ''}${text('Node Type')}${on}${p['Index Name'] ? ` using ${text('Index Name')}` : ''}`,
    detail: [text('Index Cond', 'Index condition: '), text('Hash Cond', 'Join on: '), text('Merge Cond', 'Join on: '), text('Join Filter', 'Join filter: '), text('Filter', 'Filter: '), text('Sort Key', 'Sort by: '), text('Group Key', 'Group by: '), number(p['Rows Removed by Filter']) ? `${text('Rows Removed by Filter')} rows removed by the filter` : ''].filter(Boolean).join('. '),
    estimatedRows: number(p['Plan Rows']), actualRows: actual === null ? null : actual * loops, ms: ms === null ? null : (ms * loops) / Math.min(processes, Math.max(loops, 1)), cost: number(p['Total Cost']),
    fullScan: p['Node Type'] === 'Seq Scan',
    children: (p.Plans ?? []).map((child) => fromPostgres(child, below)),
  }
}

interface ClickhousePlan { 'Node Type': string; Description?: string; Plans?: ClickhousePlan[]; Indexes?: Record<string, unknown>[] }
function fromClickhouse(p: ClickhousePlan): PlanNode {
  const reads = p['Node Type'].startsWith('ReadFrom')
  // Each index leaves less to read than the one before it. A granule is usually 8192 rows.
  const indexes = p.Indexes ?? []
  const all = number(indexes[0]?.['Initial Granules'])
  const left = number(indexes.at(-1)?.['Selected Granules'])
  const used = indexes.filter((i) => i['Condition'] !== undefined && i['Condition'] !== 'true').map((i) => `${String(i['Name'] ?? i['Type'])}: ${String(i['Condition'])}`)
  return {
    title: reads && p.Description ? `${p['Node Type']} on ${p.Description}` : p['Node Type'],
    detail: [reads ? '' : (p.Description ?? ''), ...used, all !== null && left !== null ? `Reads ${left} of ${all} granules` : ''].filter(Boolean).join('. '),
    estimatedRows: null, actualRows: null, ms: null, cost: null, fullScan: p['Node Type'] === 'ReadFromMergeTree' && (all === null || (left === all && all > 1)),
    children: (p.Plans ?? []).map(fromClickhouse),
  }
}

interface DuckdbPlan { name: string; children?: DuckdbPlan[]; extra_info?: Record<string, unknown> | string; timing?: number; intermediate_rows?: number }
const DUCKDB_FRAME = /^(?:RESULT_COLLECTOR|EXPLAIN_ANALYZE|QUERY_ROOT)$/
function fromDuckdb(p: DuckdbPlan, measured: boolean): PlanNode[] {
  const children = (p.children ?? []).flatMap((c) => fromDuckdb(c, measured))
  if (DUCKDB_FRAME.test(p.name.trim())) return children
  const extra = typeof p.extra_info === 'object' ? p.extra_info : {}
  const text = (key: string): string => { const v = extra[key]; return v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v) }
  const words = p.name.trim().toLowerCase().replaceAll('_', ' ')
  const table = text('Table').split('.').at(-1)!
  const detail = Object.keys(extra).filter((k) => !/^(?:Table|Type|Estimated Cardinality|Projections|__.*)$/.test(k) && text(k)).map((k) => `${k}: ${text(k)}`)
  return [{
    title: `${words[0]!.toUpperCase()}${words.slice(1)}${table ? ` on ${table}` : ''}`, detail: detail.join('. '),
    estimatedRows: number(String(extra['Estimated Cardinality'] ?? '').replace(/^~/, '')), actualRows: measured ? number(p.intermediate_rows) : null,
    // DuckDB counts the seconds of each step alone, over all its threads.
    ms: measured ? (p.timing ?? 0) * 1000 + children.reduce((sum, c) => sum + (c.ms ?? 0), 0) : null, cost: null,
    fullScan: Boolean(table) && !text('Filters') && !/index/i.test(text('Type')), children,
  }]
}

/** MySQL draws the tree with indented arrows. */
function fromTree(text: string): PlanNode[] {
  const roots: PlanNode[] = []
  const stack: { depth: number; node: PlanNode }[] = []
  for (const line of text.split('\n')) {
    const found = /^(\s*)-> (.*)$/.exec(line)
    if (!found) continue
    const depth = found[1]!.length
    const body = found[2]!
    const estimate = /\(cost=([\d.e+]+)(?:\.\.([\d.e+]+))? rows=([\d.e+]+)\)/.exec(body)
    const rowsOnly = estimate ? null : /\(rows=([\d.e+]+)\)/.exec(body)
    const actual = /\(actual time=[\d.e+-]+\.\.([\d.e+-]+) rows=([\d.e+]+) loops=(\d+)\)/.exec(body)
    const loops = Number(actual?.[3] ?? 1)
    const title = body.replace(/\s*\((?:cost=|rows=|actual time=|never executed)[^)]*\)/g, '').trim()
    const colon = title.indexOf(': ')
    const node: PlanNode = {
      title: colon > 0 ? title.slice(0, colon) : title, detail: colon > 0 ? title.slice(colon + 2) : body.includes('(never executed)') ? 'Never executed' : '',
      cost: number(estimate?.[2] ?? estimate?.[1]), estimatedRows: number(estimate?.[3] ?? rowsOnly?.[1]),
      actualRows: actual ? Number(actual[2]) * loops : null, ms: actual ? Number(actual[1]) * loops : null, fullScan: /^Table scan on (?!<)/.test(title), children: [],
    }
    while (stack.length && stack.at(-1)!.depth >= depth) stack.pop()
    const parent = stack.at(-1)
    if (parent) parent.node.children.push(node)
    else roots.push(node)
    stack.push({ depth, node })
  }
  return roots
}

/** SQLite gives each step an id and the id of the step above it. It has no costs or times. */
function fromSqlite(rows: (string | null)[][]): PlanNode[] {
  const nodes = new Map<string, PlanNode>()
  const roots: PlanNode[] = []
  for (const [id, parent, , detail] of rows) {
    const node: PlanNode = { title: detail!, detail: '', estimatedRows: null, actualRows: null, ms: null, cost: null, fullScan: /^SCAN (?!CONSTANT|\()/.test(detail!) && !/USING/.test(detail!), children: [] }
    nodes.set(id!, node)
    ;(nodes.get(parent!)?.children ?? roots).push(node)
  }
  return roots
}

/** SQL Server gives each step a number and that of the step above it. */
function fromMssql(columns: string[], rows: (string | null)[][]): PlanNode[] {
  const at = (row: (string | null)[], name: string): string | null => row[columns.indexOf(name)] ?? null
  const nodes = new Map<string, PlanNode>()
  const roots: PlanNode[] = []
  for (const row of rows) {
    const operator = at(row, 'PhysicalOp')
    // The first row is the statement itself.
    if (!operator) continue
    const logical = at(row, 'LogicalOp')
    const argument = at(row, 'Argument') ?? ''
    const object = /OBJECT:\((.*?)\)(?:,|$| )/.exec(argument)?.[1]?.split('.').slice(-2).map((p) => p.replace(/^\[|\].*$/g, '')).join(' using ') ?? ''
    const executions = number(at(row, 'EstimateExecutions')) ?? 1
    const estimate = number(at(row, 'EstimateRows'))
    const node: PlanNode = {
      title: `${operator}${logical && logical !== operator ? ` (${logical})` : ''}${object ? ` on ${object}` : ''}`, detail: argument.replace(/OBJECT:\(.*?\)(?:, ?|$| )/, '').trim(),
      estimatedRows: estimate === null ? null : estimate * executions, actualRows: number(at(row, 'Rows')), ms: null, cost: number(at(row, 'TotalSubtreeCost')),
      fullScan: /^(?:Table Scan|Clustered Index Scan)$/.test(operator), children: [],
    }
    nodes.set(at(row, 'NodeId')!, node)
    ;(nodes.get(at(row, 'Parent')!)?.children ?? roots).push(node)
  }
  return roots
}

/** Oracle writes each step as a row, with the number of the step above it. */
function fromOracle(columns: string[], rows: (string | null)[][]): PlanNode[] {
  const nodes = new Map<string, PlanNode>()
  const roots: PlanNode[] = []
  for (const row of rows) {
    const at = (name: string): string => row[columns.findIndex((c) => c.toLowerCase() === name)] ?? ''
    const words = `${at('operation')} ${at('options')}`.trim().toLowerCase()
    const plain = (text: string): string => text.replaceAll('"', '')
    const node: PlanNode = {
      title: `${words[0]?.toUpperCase() ?? 'Step'}${words.slice(1)}${at('object_name') ? ` on ${at('object_name')}` : ''}`,
      detail: [at('access_predicates') && `Finds by ${plain(at('access_predicates'))}`, at('filter_predicates') && `Filter: ${plain(at('filter_predicates'))}`].filter(Boolean).join('. '),
      estimatedRows: number(at('cardinality')), actualRows: null, ms: null, cost: number(at('cost')), fullScan: /^(?:table access|mat_view access) .*full$/.test(words), children: [],
    }
    nodes.set(at('id'), node)
    ;(nodes.get(at('parent_id'))?.children ?? roots).push(node)
  }
  return roots
}

/** The first row sums up the whole query. The others name their parents, of which a step can have more than one. */
function fromSnowflake(columns: string[], rows: (string | null)[][]): PlanNode[] {
  const nodes = new Map<string, PlanNode>()
  const roots: PlanNode[] = []
  for (const row of rows) {
    const at = (name: string): string => row[columns.findIndex((c) => c.toLowerCase() === name)] ?? ''
    if (/^GlobalStats$/i.test(at('operation'))) continue
    const [all, read] = [at('partitionstotal'), at('partitionsassigned')]
    const node: PlanNode = {
      title: `${at('operation')}${at('objects') ? ` on ${at('objects')}` : ''}`, detail: [at('expressions'), all && `Reads ${read} of ${all} partitions`].filter(Boolean).join('. '),
      estimatedRows: null, actualRows: null, ms: null, cost: null, fullScan: Number(all) > 1 && all === read, advice: 'If it is large, a filter on the columns that it is sorted by reads less.', children: [],
    }
    nodes.set(at('id'), node)
    const parent = /\d+/.exec(at('parentoperators'))?.[0]
    ;((parent === undefined ? undefined : nodes.get(parent))?.children ?? roots).push(node)
  }
  return roots
}

interface CypherPlan { operatorType: string; arguments: Record<string, { _value?: unknown } | undefined>; children?: CypherPlan[] }
function cypherPlan(p: CypherPlan): PlanNode {
  const at = (name: string): unknown => p.arguments[name]?._value
  const title = p.operatorType.replace(/@.*$/, '')
  const hits = number(at('DbHits'))
  const spent = number(at('Time'))
  const rows = (v: unknown): number | null => { const n = number(v); return n === null ? null : Math.round(n) }
  return {
    title: title.replace(/([a-z])([A-Z])/g, (_all, a: string, b: string) => `${a} ${b.toLowerCase()}`),
    detail: [String(at('Details') ?? '').replaceAll('`', ''), ...(hits === null ? [] : [`${hits.toLocaleString('en')} looks into the store`])].filter(Boolean).join('. ').slice(0, 600),
    estimatedRows: rows(at('EstimatedRows')), actualRows: rows(at('Rows')), ms: spent === null ? null : spent / 1e6, cost: null,
    fullScan: /^(?:AllNodesScan|NodeByLabelScan|(?:Partitioned|Union|Undirected|Directed)?(?:All|Union)?\w*(?:NodeByLabelScan|AllNodesScan|RelationshipTypeScan|AllRelationshipsScan))$/.test(title),
    advice: /AllNodes|AllRelationships/.test(title) ? 'It looks at everything in the database. Name a label or a type.' : 'It looks at every node with this label. An index on the property that is searched for finds them directly.',
    children: (p.children ?? []).map(cypherPlan),
  }
}

const ACCESS: Record<string, string> = { ALL: 'Table scan', index: 'Index scan', range: 'Index range', ref: 'Index lookup', eq_ref: 'Unique index lookup', const: 'One row', system: 'One row' }

export function readPlan(columns: string[], rows: (string | null)[][], style: PlanStyle): PlanNode[] {
  if (style === 'postgres') return (JSON.parse(rows.map((r) => r[0]).join('')) as { Plan: PostgresPlan }[]).map((p) => fromPostgres(p.Plan))
  if (style === 'duckdb') {
    // The plan comes with a name for each kind before it.
    const plan = JSON.parse(rows[0]!.at(-1)!) as DuckdbPlan[] | { operator?: DuckdbPlan[] }
    return Array.isArray(plan) ? plan.flatMap((p) => fromDuckdb(p, false)) : (plan.operator ?? []).flatMap((p) => fromDuckdb(p, true))
  }
  if (style === 'clickhouse') return (JSON.parse(rows.map((r) => r[0]).join('\n')) as { Plan: ClickhousePlan }[]).map((p) => fromClickhouse(p.Plan))
  if (style === 'mysql') return fromTree(rows.map((r) => r[0]).join('\n'))
  if (style === 'sqlite') return fromSqlite(rows)
  if (style === 'mssql') return fromMssql(columns, rows)
  if (style === 'oracle') return fromOracle(columns, rows)
  if (style === 'neo4j') return [cypherPlan(JSON.parse(rows[0]![0]!) as CypherPlan)]
  if (style === 'trino') return trinoPlan(rows.map((r) => r[0]).join('\n'))
  if (style === 'spanner') return spannerPlan(JSON.parse(rows[0]![0]!) as SpannerNode[])
  if (style === 'databricks') return databricksPlan(rows.map((r) => r[0] ?? '').join('\n'))
  if (style === 'hana') return hanaPlan(columns, rows)
  if (style === 'db2') return db2Plan(columns, rows)
  if (style === 'redshift') return redshiftPlan(rows.map((r) => r[0] ?? '').join('\n'))
  if (style === 'snowflake') return fromSnowflake(columns, rows)
  if (style === 'bigquery') {
    const [first, ...steps] = rows.map(([title, detail, read, , ms]): PlanNode => ({ title: title ?? '', detail: detail ?? '', estimatedRows: null, actualRows: number(read), ms: number(ms), cost: null, fullScan: false, children: [] }))
    return first ? [{ ...first, children: steps }] : []
  }
  return rows.map((row) => {
    const at = (name: string): string | null => row[columns.findIndex((c) => c.toLowerCase() === name)] ?? null
    const type = at('type') ?? ''
    return {
      title: at('table') ? `${ACCESS[type] ?? type} on ${at('table')}` : (at('select_type') ?? 'Step'),
      detail: [at('key') && `Index ${at('key')}`, at('ref') && `on ${at('ref')}`, at('extra')].filter(Boolean).join('. '),
      estimatedRows: number(at('rows')), actualRows: number(at('r_rows')), ms: null, cost: null, fullScan: type === 'ALL' && !at('table')?.startsWith('<'), children: [],
    }
  })
}

/** A plan as short as it can be, for a model to read. */
export function compactPlan(nodes: PlanNode[]): Record<string, unknown>[] {
  return nodes.map((n) => ({
    step: n.title, ...(n.detail ? { detail: n.detail } : {}), ...(n.estimatedRows !== null ? { about_rows: n.estimatedRows } : {}), ...(n.actualRows !== null ? { actual_rows: n.actualRows } : {}),
    ...(n.ms !== null ? { ms: n.ms } : {}), ...(n.cost !== null ? { cost: n.cost } : {}), ...(n.fullScan ? { reads_whole_table: true } : {}), ...(n.children.length ? { from: compactPlan(n.children) } : {}),
  }))
}
