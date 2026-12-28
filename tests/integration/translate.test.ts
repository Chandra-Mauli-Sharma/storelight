import { fork } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import type { HostReply } from '../../src/core/sqliteHost'
import { Workspace } from '../../src/core/workspace'
import { translate, type Dialect } from '../../src/shared/translate'
import type { ConnectionProfile } from '../../src/shared/types'

const host = (file: string) => () => {
  const child = fork(join(import.meta.dirname, `../../src/core/${file}.ts`), { silent: true })
  return { send: (m: unknown) => void child.send(m as object), onMessage: (l: (m: HostReply) => void) => void child.on('message', (m) => l(m as HostReply)), onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL') }
}
setSqliteProcess(host('sqliteHost') as never)
setDuckdbProcess(host('duckdbHost') as never)

const SERVERS: { name: string; engine: Dialect; port: number; user: string; password: string; database: string; at: string }[] = [
  { name: 'MySQL', engine: 'mysql', port: 33061, user: 'root', password: 'testpw', database: '', at: 'tran_a' },
  { name: 'MariaDB', engine: 'mysql', port: 33062, user: 'root', password: 'testpw', database: '', at: 'tran_a' },
  { name: 'PostgreSQL', engine: 'postgres', port: 54321, user: 'postgres', password: 'testpw', database: 'shop', at: 'shop' },
  { name: 'SQL Server', engine: 'mssql', port: 14331, user: 'sa', password: 'Test-pw-1', database: '', at: 'tempdb' },
  { name: 'Oracle', engine: 'oracle', port: 11521, user: 'shop', password: 'testpw', database: 'FREEPDB1', at: '' },
  { name: 'SQLite', engine: 'sqlite', port: 1, user: '', password: '', database: '', at: '' },
  { name: 'DuckDB', engine: 'duckdb', port: 1, user: '', password: '', database: '', at: '' },
]
const open = new Map<string, Workspace>()
let folder: string
type Rows = (string | null)[][]
const run = async (server: (typeof SERVERS)[number], sql: string): Promise<Rows> => {
  const report = await open.get(server.name)!.run('t', sql, { database: server.at, maxRows: 5000, manualCommit: false })
  const failed = report.outcomes.find((o) => o.error)
  if (failed) throw new Error(failed.error!.message)
  return (report.outcomes.at(-1)?.results.at(-1)?.rows ?? []) as Rows
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'storelight-translate-'))
  await Promise.all(SERVERS.map(async (s) => {
    const file = join(folder, `a.${s.engine}`)
    if (s.engine === 'sqlite') await writeFile(file, '')
    if (s.engine === 'duckdb') { const { DuckDBInstance } = await import('@duckdb/node-api'); (await DuckDBInstance.create(file)).closeSync() }
    const w = new Workspace({
      id: s.name, name: s.name, engine: s.engine, host: '127.0.0.1', port: s.port, user: s.user, database: s.database, file, environment: 'development', readOnly: false, tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' },
      ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
    } satisfies ConnectionProfile, { password: s.password })
    open.set(s.name, w)
    if (s.engine === 'mysql') await w.run('t', 'CREATE DATABASE IF NOT EXISTS tran_a', { database: '', maxRows: 1, manualCommit: false })
    for (const t of ['tr_orders', 'tr_people']) await run(s, `DROP TABLE ${t}`).catch(() => {})
    const [text, time] = [s.engine === 'oracle' ? 'varchar2(60)' : s.engine === 'mssql' ? 'nvarchar(60)' : 'varchar(60)', { mysql: 'datetime', mssql: 'datetime2(0)', oracle: 'date', sqlite: 'text', postgres: 'timestamp', duckdb: 'timestamp' }[s.engine]]
    const at = (d: string): string => (s.engine === 'oracle' ? `TO_DATE('${d}', 'YYYY-MM-DD HH24:MI:SS')` : `'${d}'`)
    await run(s, `CREATE TABLE tr_people (id int PRIMARY KEY, name ${text}, city ${text})`)
    await run(s, `CREATE TABLE tr_orders (id int PRIMARY KEY, person int, total int, made ${time}, note ${text})`)
    for (const [i, n, c] of [[1, 'Asha', 'Pune'], [2, 'Ravi', 'Goa'], [3, 'Meera', null]] as const) await run(s, `INSERT INTO tr_people VALUES (${i}, '${n}', ${c ? `'${c}'` : 'NULL'})`)
    for (const [i, p, t, d, n] of [[1, 1, 100, '2026-01-31 10:20:30', 'Gift'], [2, 1, 250, '2026-02-28 23:59:59', 'gift wrap'], [3, 2, 80, '2026-02-01 00:00:00', null], [4, 3, 75, '2025-12-31 08:05:09', '50% off'], [5, 2, 81, '2026-11-05 13:00:00', 'late']] as const) await run(s, `INSERT INTO tr_orders VALUES (${i}, ${p}, ${t}, ${at(d)}, ${n ? `'${n}'` : 'NULL'})`)
  }))
}, 90_000)
afterAll(async () => {
  await Promise.all(SERVERS.map(async (s) => {
    for (const t of ['tr_orders', 'tr_people']) await run(s, `DROP TABLE ${t}`).catch(() => {})
    if (s.engine === 'mysql') await run(s, 'DROP DATABASE tran_a').catch(() => {})
    await open.get(s.name)?.close()
  }))
  await rm(folder, { recursive: true, force: true })
}, 30_000)

/** Each is written the way people write it for that database. */
const QUERIES: Record<Dialect, string[]> = {
  mysql: [
    "SELECT `id`, IFNULL(`note`, 'none') AS n FROM `tr_orders` AS o ORDER BY id LIMIT 3",
    'SELECT id FROM tr_orders ORDER BY id LIMIT 1, 2', 'SELECT id FROM tr_orders ORDER BY id LIMIT 2 OFFSET 3',
    "SELECT DATE_FORMAT(made, '%Y-%m') AS m, SUM(total) AS s FROM tr_orders GROUP BY DATE_FORMAT(made, '%Y-%m') ORDER BY m", "SELECT DATE_FORMAT(made, '%d/%m/%Y %H:%i:%s') AS m FROM tr_orders ORDER BY id",
    'SELECT YEAR(made) AS y, MONTH(made) AS m, DAY(made) AS d, HOUR(made) AS h, QUARTER(made) AS q FROM tr_orders ORDER BY id',
    "SELECT IF(total > 90 && total < 200, 'mid', \"it's other\") AS k FROM tr_orders ORDER BY id", "SELECT id FROM tr_orders WHERE total < 80 || total > 200 ORDER BY id",
    "SELECT CONCAT(p.name, ' ', o.total) AS t FROM tr_orders o JOIN tr_people AS p ON p.id = o.person ORDER BY o.id",
    "SELECT person, GROUP_CONCAT(total ORDER BY total DESC SEPARATOR '; ') AS t FROM tr_orders GROUP BY person ORDER BY person", 'SELECT person, GROUP_CONCAT(total ORDER BY id) AS t FROM tr_orders GROUP BY person ORDER BY person',
    "SELECT id FROM tr_orders WHERE note LIKE 'GIFT%' ORDER BY id", "SELECT id FROM tr_orders WHERE note NOT LIKE '%GIFT%' ORDER BY id", "SELECT id FROM tr_orders WHERE note LIKE '50\\% o%'",
    "SELECT id FROM tr_orders WHERE made >= '2026-02-01' - INTERVAL 1 DAY AND total > 90 ORDER BY id".replace("'2026-02-01'", 'DATE(made)'), 'SELECT DATEDIFF(DATE_ADD(made, INTERVAL 1 MONTH), made) AS d FROM tr_orders ORDER BY id', 'SELECT DATEDIFF(DATE_SUB(made, INTERVAL 26 HOUR), made) AS d FROM tr_orders ORDER BY id',
    'SELECT CAST(total AS CHAR) AS t, CAST(total / 2 AS SIGNED) AS h FROM tr_orders WHERE total = 100', "SELECT LOCATE('i', name) AS p, CHAR_LENGTH(name) AS l, SUBSTRING(name, 2) AS s, LEFT(name, 2) AS a, RIGHT(name, 2) AS b, UCASE(name) AS u FROM tr_people ORDER BY id",
    'SELECT MOD(total, 7) AS m, CEILING(total) AS c, POW(total, 2) AS p, GREATEST(total, 90) AS g, LEAST(total, 90) AS l, TRUNCATE(total, 0) AS t FROM tr_orders ORDER BY id', 'SELECT COUNT(*) AS n FROM tr_people WHERE city <=> NULL',
    'WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4) SELECT i FROM n ORDER BY i', 'SELECT COUNT(*) AS n FROM tr_orders WHERE made < NOW() + INTERVAL 100 YEAR',
    'SELECT x.person FROM (SELECT person, SUM(total) AS s FROM tr_orders GROUP BY person ORDER BY s DESC LIMIT 1) AS x', 'SELECT name, RANK() OVER (ORDER BY id DESC) AS r FROM tr_people ORDER BY id', '# how many\nSELECT 1 AS one;', 'SELECT ISNULL(city) + 0 AS e FROM tr_people WHERE id = 99',
  ],
  postgres: [
    'SELECT "id", total::text || \' x\' AS t FROM tr_orders ORDER BY id LIMIT 2', "SELECT (total * 2)::int AS a, '7'::integer + 1 AS b FROM tr_orders ORDER BY id", "SELECT COALESCE(city, '-') || '/' || name AS t FROM tr_people ORDER BY id",
    "SELECT TO_CHAR(DATE_TRUNC('month', made), 'YYYY-MM-DD') AS m, COUNT(*) AS n FROM tr_orders GROUP BY DATE_TRUNC('month', made) ORDER BY m", "SELECT TO_CHAR(DATE_TRUNC('year', made), 'YYYY-MM-DD') AS m, TO_CHAR(DATE_TRUNC('hour', made), 'YYYY-MM-DD HH24:MI') AS h, TO_CHAR(DATE_TRUNC('quarter', made), 'YYYY-MM-DD') AS q FROM tr_orders ORDER BY id",
    "SELECT EXTRACT(YEAR FROM made) AS y, EXTRACT(MINUTE FROM made) AS m FROM tr_orders ORDER BY id", "SELECT id FROM tr_orders WHERE note ILIKE 'gift%' ORDER BY id", "SELECT TO_CHAR(made + INTERVAL '7 days', 'YYYY-MM-DD') AS d, TO_CHAR(made - INTERVAL '1 month', 'YYYY-MM') AS e FROM tr_orders ORDER BY id",
    "SELECT person, STRING_AGG(total::text, ', ' ORDER BY total) AS t FROM tr_orders GROUP BY person ORDER BY person", "SELECT SUBSTRING(name FROM 2 FOR 2) AS s, POSITION('a' IN name) AS p, STRPOS(name, 'a') AS q FROM tr_people ORDER BY id",
    'SELECT id FROM tr_orders ORDER BY total DESC OFFSET 1 LIMIT 2', 'SELECT person FROM tr_orders UNION SELECT id FROM tr_people ORDER BY 1 LIMIT 2', 'SELECT id FROM tr_people EXCEPT SELECT person FROM tr_orders WHERE total > 200', 'SELECT COUNT(*) AS n FROM tr_people WHERE city IS NOT DISTINCT FROM NULL',
    "SELECT CASE WHEN TRUE THEN 'a' ELSE 'b' END || CASE WHEN id = 1 THEN 'x' ELSE 'y' END AS t FROM tr_people ORDER BY id", 'SELECT id FROM tr_orders FETCH FIRST 1 ROW ONLY', "SELECT $$it's$$ AS t", "SELECT E'a\\nb' AS t", 'UPDATE tr_people SET city = city || \'\' WHERE id = 1; SELECT city FROM tr_people WHERE id = 1',
  ],
  mssql: [
    "SELECT TOP 2 [id], ISNULL([note], N'none') AS n FROM [tr_orders] ORDER BY [id]", 'SELECT DISTINCT TOP (2) person FROM tr_orders ORDER BY person', 'SELECT id FROM tr_orders ORDER BY id OFFSET 1 ROWS FETCH NEXT 2 ROWS ONLY', 'SELECT id FROM tr_orders ORDER BY id OFFSET 3 ROWS',
    "SELECT FORMAT(made, 'yyyy-MM-dd HH:mm:ss') AS m FROM tr_orders ORDER BY id", "SELECT DATEPART(hour, made) AS h, DATEDIFF(day, made, DATEADD(day, 3, made)) AS d, IIF(total > 90, 'big', 'small') AS k FROM tr_orders ORDER BY id",
    "SELECT FORMAT(DATEADD(quarter, -1, made), 'yyyy-MM') AS m FROM tr_orders WHERE id <> 1 ORDER BY id", "SELECT CHARINDEX('a', name) AS p, LEN(name) AS l, SUBSTRING(name, 1, 2) AS s FROM tr_people ORDER BY id", 'SELECT CONVERT(nvarchar(20), total) AS t, CAST(total AS decimal(10, 2)) + 1 AS d FROM tr_orders WHERE id = 1',
    "SELECT person, STRING_AGG(total, '-') WITHIN GROUP (ORDER BY total DESC) AS t FROM tr_orders GROUP BY person ORDER BY person", "SELECT FORMAT(CAST(made AS date), 'yyyy-MM-dd') AS d FROM tr_orders ORDER BY id", 'WITH n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3) SELECT i FROM n ORDER BY i', 'SELECT COUNT(*) AS n FROM tr_orders WHERE made < GETDATE() OR made < DATEADD(year, 100, SYSDATETIME())',
  ],
  oracle: [
    "SELECT NVL(note, 'none') AS n FROM tr_orders ORDER BY id FETCH FIRST 3 ROWS ONLY", "SELECT name || '-' || NVL(city, '?') AS t FROM tr_people ORDER BY id", "SELECT TO_CHAR(TRUNC(made, 'MM'), 'YYYY-MM-DD') AS m, TO_CHAR(TRUNC(made), 'YYYY-MM-DD') AS d FROM tr_orders ORDER BY id",
    "SELECT DECODE(person, 1, 'one', 2, 'two', 'more') AS t, NVL2(note, 1, 0) AS h FROM tr_orders ORDER BY id", "SELECT TO_CHAR(ADD_MONTHS(made, 2), 'YYYY-MM') AS m FROM tr_orders ORDER BY id", "SELECT person, LISTAGG(total, ',') WITHIN GROUP (ORDER BY total) AS t FROM tr_orders GROUP BY person ORDER BY person",
    "SELECT 1 + 1 AS n FROM dual", 'SELECT "ID", SUBSTR("NAME", 2, 2) AS s, INSTR(name, \'a\') AS i FROM "TR_PEOPLE" ORDER BY id', 'SELECT id FROM tr_people MINUS SELECT person FROM tr_orders WHERE total > 200', "SELECT COUNT(*) AS n FROM tr_orders WHERE made < SYSDATE + INTERVAL '30' DAY", "SELECT q'[it's]' AS t FROM dual", 'SELECT MOD(total, 7) AS m FROM tr_orders ORDER BY id OFFSET 2 ROWS FETCH NEXT 1 ROW ONLY',
  ],
  sqlite: [
    "SELECT strftime('%Y-%m', made) AS m, count(*) AS n FROM tr_orders GROUP BY strftime('%Y-%m', made) ORDER BY m", "SELECT id FROM tr_orders WHERE note LIKE 'GIFT%' ORDER BY id LIMIT 1", "SELECT ifnull(city, '-') || name AS t, instr(name, 'a') AS i, substr(name, 1, 1) AS s FROM tr_people ORDER BY id", "SELECT person, group_concat(total, '+' ORDER BY total) AS t FROM tr_orders GROUP BY person ORDER BY person", 'SELECT max(total, 90) AS m FROM tr_orders WHERE id == 1', "SELECT count(*) AS n FROM tr_orders WHERE date(made) < date('now') OR made < datetime('now')",
  ],
  duckdb: [
    "SELECT strftime(made, '%Y-%m') AS m, COUNT(*) AS n FROM tr_orders GROUP BY strftime(made, '%Y-%m') ORDER BY m", "SELECT STRFTIME(DATE_TRUNC('month', made) + INTERVAL 1 MONTH, '%Y-%m-%d') AS d, total::VARCHAR || '!' AS t FROM tr_orders ORDER BY id", "SELECT YEAR(made) AS y, date_diff('day', made::DATE, (made + INTERVAL '2 days')::DATE) AS d FROM tr_orders ORDER BY id", "SELECT person, string_agg(total, ',' ORDER BY id) AS t FROM tr_orders GROUP BY person ORDER BY person",
  ],
}
/** Numbers and empty texts that say the same. Oracle keeps an empty text as no value. */
const same = (rows: Rows): Rows => rows.map((r) => r.map((c) => (c === null || c === '' ? null : /^-?\d+(?:\.\d+)?$/.test(c) ? String(Number(c)) : /^(?:true|false)$/.test(c) ? (c === 'true' ? '1' : '0') : c)))
/** What cannot be the same: the notes have to say so. */
const DIFFERS: [string, Dialect | '', RegExp][] = [['DATE_ADD(made, INTERVAL 1 MONTH)', 'oracle', /ADD_MONTHS/], ['POSITION(', '', /capitals from small letters/], ["CHARINDEX('a'", '', /capitals from small letters/], ["instr(name, 'a')", '', /capitals from small letters/], ["INSTR(name, 'a')", '', /capitals from small letters/], ["GROUP BY DATE_TRUNC(", 'mysql', /GROUP BY just as it is written/]]

for (const from of Object.keys(QUERIES) as Dialect[]) {
  it(`gives the same rows elsewhere for queries of ${from}`, async () => {
    const wrong: string[] = []
    const source = SERVERS.find((s) => s.engine === from)!
    for (const sql of QUERIES[from]) {
      const wanted = await run(source, sql).then(same, (e: Error) => { wrong.push(`${from} itself: ${e.message}\n${sql}`); return null })
      if (!wanted) continue
      await Promise.all(SERVERS.filter((s) => s.engine !== from).map(async (s) => {
        const t = translate(sql, from, s.engine)
        const got = await run(s, t.sql).then(same, (e: Error) => e.message)
        if (JSON.stringify(got) !== JSON.stringify(wanted) && !DIFFERS.some(([part, engine, note]) => sql.includes(part) && (!engine || engine === s.engine) && note.test(t.notes.join(' ')))) wrong.push(`${from} to ${s.name}\n  ${sql}\n  ${t.sql}\n  ${t.notes.join(' ')}\n  wanted ${JSON.stringify(wanted)}\n  got    ${JSON.stringify(got)}`)
      }))
    }
    expect(wrong.join('\n\n')).toBe('')
  }, 120_000)
}
