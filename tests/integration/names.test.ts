import { fork } from 'node:child_process'
import { copyFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { setDuckdbProcess } from '../../src/core/duckdb'
import { setSqliteProcess } from '../../src/core/sqlite'
import { Workspace } from '../../src/core/workspace'
import { unknownNames } from '../../src/shared/names'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const spawn = (name: string) => {
  const child = fork(join(import.meta.dirname, '../../src/core', name), { silent: true })
  return {
    send: (m: object) => { if (child.connected) child.send(m) }, onMessage: (l: (m: never) => void) => void child.on('message', (m) => l(m as never)),
    onExit: (l: () => void) => void child.on('exit', l), kill: () => void child.kill('SIGKILL'),
  }
}
setDuckdbProcess(() => spawn('duckdbHost.ts'))
setSqliteProcess(() => spawn('sqliteHost.ts'))

const at = (engine: Engine, port: number, user: string, database: string, file?: string): ConnectionProfile => ({
  id: engine, name: 'test', engine, host: '127.0.0.1', port, user, database, environment: 'development', readOnly: false, ...(file ? { file } : {}),
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 0,
})

const file = join(tmpdir(), `names-${process.pid}`)

/** Whatever a server runs must not be marked, and what is marked must not run. */
describe.each([
  { name: 'MySQL', profile: at('mysql', 33061, 'root', 'shop'), password: 'testpw', main: 'shop' },
  { name: 'PostgreSQL', profile: at('postgres', 54321, 'postgres', 'shop'), password: 'testpw', main: 'public' },
  { name: 'SQL Server', profile: at('mssql', 14331, 'sa', 'tempdb'), password: 'Test-pw-1', main: 'dbo' },
  { name: 'SQLite', profile: at('sqlite', 0, '', '', `${file}.sqlite`), password: '', main: 'main' },
  { name: 'DuckDB', profile: at('duckdb', 0, '', '', `${file}.duckdb`), password: '', main: 'main' },
])('names in a query on $name', ({ profile, password, main }) => {
  const { engine } = profile
  const ws = new Workspace(profile, { password })
  const failure = async (sql: string): Promise<string | null> => (await ws.run('t', sql, { database: '', maxRows: 50, manualCommit: false })).outcomes.find((o) => o.error)?.error?.message ?? null
  const catalog = async () => ({
    main, schemas: [main], routines: [],
    tables: Object.entries(await ws.catalog('', (s) => s.columnNames(main))).map(([name, columns]) => ({ schema: main, name, columns: columns.map((c) => ({ name: c })) })),
  })
  beforeAll(async () => {
    if (engine === 'sqlite') await writeFile(profile.file!, '')
    if (engine === 'duckdb') await copyFile(join(import.meta.dirname, '../../npm/check.duckdb'), profile.file!)
    for (const sql of ['DROP TABLE IF EXISTS nm_lines', 'DROP TABLE IF EXISTS nm_people', 'CREATE TABLE nm_people (id int, full_name varchar(40), city varchar(40), born date)', 'CREATE TABLE nm_lines (id int, person_id int, amount int, state varchar(10))', "INSERT INTO nm_people VALUES (1, 'Asha', 'Pune', '1990-01-02')", "INSERT INTO nm_lines VALUES (1, 1, 5, 'new')"]) expect(await failure(sql), sql).toBeNull()
  })
  afterAll(async () => { for (const t of ['nm_lines', 'nm_people']) await failure(`DROP TABLE IF EXISTS ${t}`); await ws.close(); if (profile.file) await rm(profile.file, { force: true }) })

  it('marks nothing in a query that works', async () => {
    const known = await catalog()
    const only: Partial<Record<Engine, string[]>> = {
      mysql: ['SELECT DATE_ADD(born, INTERVAL 1 MONTH), YEAR(born) FROM nm_people', "SELECT GROUP_CONCAT(state ORDER BY id SEPARATOR ';') FROM nm_lines", 'SELECT TIMESTAMPDIFF(YEAR, born, NOW()) FROM nm_people', 'SELECT STRAIGHT_JOIN p.id FROM nm_people p, nm_lines l', 'SELECT CONVERT(amount, CHAR), CAST(amount AS SIGNED) FROM nm_lines', 'EXPLAIN FORMAT=TREE SELECT id FROM nm_lines', 'SELECT id FROM nm_lines WHERE state REGEXP "n" AND amount DIV 2 = 2', 'SELECT id FROM nm_lines LOCK IN SHARE MODE', 'SELECT * FROM mysql.user LIMIT 1', 'SELECT EXTRACT(YEAR_MONTH FROM born), TRIM(BOTH " " FROM city) FROM nm_people', 'UPDATE nm_people p JOIN nm_lines l ON l.person_id = p.id SET p.city = l.state, amount = 6', "SELECT jt.a FROM nm_lines, JSON_TABLE('[1]', '$[*]' COLUMNS (a int PATH '$')) jt"],
      postgres: ["SELECT born + interval '1 day', extract(epoch FROM born), now()::date FROM nm_people", 'SELECT string_agg(state, \',\' ORDER BY id) FILTER (WHERE amount > 1) FROM nm_lines', 'SELECT id, sum(amount) OVER w FROM nm_lines WINDOW w AS (PARTITION BY person_id ORDER BY id)', 'SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY amount) FROM nm_lines', 'SELECT ctid, xmin, tableoid FROM nm_lines', 'SELECT DISTINCT ON (person_id) person_id, amount FROM nm_lines ORDER BY person_id, id DESC NULLS LAST', 'EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) SELECT id FROM nm_lines', "SELECT position('a' in city), substring(city from 1 for 2), overlay(city placing 'x' from 1), current_user FROM nm_people", 'SELECT l.*, x.total FROM nm_lines l LEFT JOIN LATERAL (SELECT sum(amount) total FROM nm_lines WHERE id = l.id) x ON true', 'UPDATE nm_lines SET amount = p.id FROM nm_people p WHERE p.id = person_id', 'DELETE FROM nm_lines l USING nm_people p WHERE p.id = l.person_id AND city = $$x$$', 'SELECT g, n FROM generate_series(1, 2) g CROSS JOIN (VALUES (1)) v(n)', 'WITH d AS (DELETE FROM nm_lines WHERE id = 9 RETURNING id, amount AS amonut) SELECT amonut FROM d', 'SELECT id FROM nm_lines WHERE amount = ANY (ARRAY[1, 5]) FOR UPDATE SKIP LOCKED', "SELECT date '2020-01-01', timestamptz '2020-01-01' FROM nm_lines", 'SELECT p FROM nm_people p', 'SELECT row_to_json(nm_people) FROM nm_people', 'SELECT id FROM nm_lines TABLESAMPLE SYSTEM (50)'],
      mssql: ['SELECT TOP 3 id, DATEDIFF(year, born, GETDATE()), DATEPART(weekday, born) FROM nm_people WITH (NOLOCK)', 'SELECT id FROM nm_lines ORDER BY id OFFSET 0 ROWS FETCH NEXT 5 ROWS ONLY OPTION (RECOMPILE)', "SELECT CONVERT(varchar(10), born, 23), TRY_CAST(city AS int) FROM nm_people", "SELECT STRING_AGG(state, ',') WITHIN GROUP (ORDER BY id) FROM nm_lines", 'SELECT p.id, s.value FROM nm_people p CROSS APPLY string_split(p.city, \',\') s', 'UPDATE l SET amount = 7 FROM nm_lines l JOIN nm_people p ON p.id = l.person_id', 'UPDATE nm_lines SET amount = 8 OUTPUT inserted.amount, deleted.amount WHERE id = 1', 'SELECT id, amount INTO #nm FROM nm_lines; SELECT n.amount FROM #nm n; DROP TABLE #nm', 'SELECT id FROM nm_lines FOR JSON PATH', 'MERGE nm_lines AS t USING (SELECT 1 AS k) s ON t.id = s.k WHEN MATCHED THEN UPDATE SET amount = 9;', 'SELECT [new] FROM (SELECT state, amount FROM nm_lines) s PIVOT (SUM(amount) FOR state IN ([new])) q'],
      sqlite: ['SELECT rowid, _rowid_, "id" FROM nm_lines', "SELECT id FROM nm_lines WHERE state GLOB 'n*' COLLATE NOCASE", 'SELECT * FROM sqlite_master', "SELECT value FROM json_each('[1]')", "INSERT INTO nm_people (id, city) VALUES (2, 'x') RETURNING id", 'SELECT name FROM pragma_table_info(\'nm_lines\')'],
      duckdb: ['FROM nm_lines SELECT id', 'SELECT * EXCLUDE (amount) FROM nm_lines', 'SELECT * REPLACE (amount + 1 AS amount) FROM nm_lines', 'SELECT id FROM nm_lines QUALIFY row_number() OVER (PARTITION BY state) = 1', "SELECT {'a': 1}.a, [x + 1 FOR x IN [1, 2]], list_transform([1], lambda y: y + 1) FROM nm_lines", 'SELECT state, sum(amount) FROM nm_lines GROUP BY ALL ORDER BY ALL', 'PIVOT nm_lines ON state USING sum(amount)', "SELECT date_part('year', born), born + INTERVAL 1 DAY FROM nm_people", 'SELECT u FROM nm_lines, unnest([1, 2]) t(u)', 'SELECT amount AS amuont, amuont + 1 FROM nm_lines', 'SELECT * FROM nm_lines l ASOF JOIN nm_people p ON l.id >= p.id'],
    }
    for (const sql of [
      'SELECT p.full_name, l.amount FROM nm_people p JOIN nm_lines l ON l.person_id = p.id WHERE amount > 1 AND city IS NOT NULL ORDER BY born DESC',
      'SELECT state, count(*) AS sttae FROM nm_lines GROUP BY state HAVING count(*) > 0 ORDER BY sttae',
      'WITH big AS (SELECT person_id AS persn_id, amount FROM nm_lines) SELECT b.persn_id, amount FROM big b JOIN nm_people ON nm_people.id = b.persn_id',
      "SELECT CASE WHEN amount BETWEEN 1 AND 9 THEN 'a' ELSE state END FROM nm_lines WHERE state IN ('new', 'old') AND NOT EXISTS (SELECT 1 FROM nm_people WHERE nm_people.id = nm_lines.id AND city = state)",
      'SELECT x.citty FROM (SELECT city AS citty FROM nm_people) x',
      'SELECT id, row_number() OVER (PARTITION BY state ORDER BY amount) rn FROM nm_lines',
      'SELECT * FROM information_schema.tables',
      "INSERT INTO nm_lines (id, amount, state) SELECT id, 3, 'z' FROM nm_people",
      'SELECT id FROM nm_lines UNION ALL SELECT id FROM nm_people',
      ...(only[engine] ?? []),
    ]) {
      if (engine === 'sqlite' && sql.includes('information_schema')) continue
      expect(await failure(sql), sql).toBeNull()
      expect(unknownNames(sql, engine, known), sql).toEqual([])
    }
  })

  it('marks what fails, and what it suggests works', async () => {
    const known = await catalog()
    for (const wrong of [
      'SELECT p.fulname FROM nm_people p', 'SELECT amout FROM nm_lines', 'SELECT id FROM nm_lins', "SELECT id FROM nm_lines WHERE statee = 'new'",
      "UPDATE nm_people SET ctiy = 'x' WHERE id = 77", 'INSERT INTO nm_lines (id, persn_id) VALUES (5, 5)', 'SELECT l.id FROM nm_lines l JOIN nm_poeple p ON p.id = l.person_id ORDER BY l.amonut',
    ]) {
      expect(await failure(wrong), wrong).not.toBeNull()
      const found = unknownNames(wrong, engine, known)
      expect(found.length, wrong).toBeGreaterThan(0)
      expect(await failure(found.toReversed().reduce((sql, u) => sql.slice(0, u.from) + u.instead! + sql.slice(u.to), wrong)), wrong).toBeNull()
    }
  })
})
