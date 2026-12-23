import { execFileSync } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import type { ConnectionProfile, Engine } from '../../src/shared/types'

const base = (engine: Engine, port: number): ConnectionProfile => ({
  id: 'x', name: 'test', engine, host: '127.0.0.1', port, user: engine === 'mysql' ? 'root' : 'postgres', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' },
  connectTimeoutMs: 8000, statementTimeoutMs: 0,
})
const signal = (): AbortSignal => new AbortController().signal
async function* pieces(text: string, size = 5000): AsyncGenerator<string> {
  for (let i = 0; i < text.length; i += size) yield text.slice(i, i + size)
}

describe.each([['MySQL', 33061, 'tests-mysql-1', 'mysqldump'], ['MariaDB', 33062, 'tests-mariadb-1', 'mariadb-dump']] as const)('%s backup', (name, port, container, dumper) => {
  let ws: Workspace
  const run = async (script: string, database = ''): Promise<void> => {
    const report = await ws.run('t', script, { database, maxRows: 10, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
  }
  const backup = async (database: string): Promise<{ text: string; rows: number }> => {
    let text = ''
    const rows = await ws.backupScript(database, { write: async (t) => { text += t }, progress: () => {} }, signal())
    return { text: text.replace(/^-- Storelight.*\n/, ''), rows }
  }
  const checksums = async (database: string): Promise<unknown> => {
    const { outcomes } = await ws.run('t', 'CHECKSUM TABLE `odd ``name`, child, places', { database, maxRows: 10, manualCommit: false })
    return outcomes[0]!.results[0]!.rows.map((r) => r[1])
  }
  beforeAll(async () => {
    ws = new Workspace({ ...base('mysql', port), statementTimeoutMs: 60_000 }, { password: 'testpw' })
    await run(`DROP DATABASE IF EXISTS bk_a; DROP DATABASE IF EXISTS bk_b; CREATE DATABASE bk_a; CREATE DATABASE bk_b; USE bk_a;
      CREATE TABLE \`odd \`\`name\` (id int AUTO_INCREMENT PRIMARY KEY, txt longtext COMMENT 'it''s; \\\\ here', bin blob, flag bit(3), price decimal(30,10), ratio double, doc json,
        at timestamp(6) NULL, day date, mood enum('a;b','c''d'), twice int GENERATED ALWAYS AS (flag * 2) STORED, latin varchar(20) CHARACTER SET latin1);
      CREATE TABLE child (id int PRIMARY KEY, parent int, CONSTRAINT to_later FOREIGN KEY (parent) REFERENCES \`odd \`\`name\`(id));
      CREATE TABLE places (id int PRIMARY KEY, spot point);
      CREATE TABLE log (what varchar(50));
      INSERT INTO \`odd \`\`name\` (id, txt, bin, flag, price, ratio, doc, at, day, mood, latin) VALUES
        (0 + 1, 'line\\nbreak; ''quoted'' \\\\ 😀', x'00FF27', b'101', 12345678901234567890.0123456789, 1e-300, '{"a": "x\\\\"y", "n": 1.50}', '2024-03-31 01:30:00.123456', '2024-02-29', 'c''d', 'café'),
        (NULL, '', '', NULL, NULL, 0.1, NULL, NULL, NULL, 'a;b', NULL), (NULL, REPEAT('long ', 200000), NULL, 0, 0, 0, '[]', NULL, NULL, NULL, NULL);
      INSERT INTO child VALUES (1, 1), (2, NULL); INSERT INTO places VALUES (1, ST_GeomFromText('POINT(1.5 -2)'));
      CREATE VIEW z_last AS SELECT id, txt AS what2 FROM \`odd \`\`name\`; CREATE VIEW a_first AS SELECT id, what2 FROM z_last;
      DELIMITER ;;
      CREATE DEFINER = CURRENT_USER TRIGGER noted AFTER INSERT ON child FOR EACH ROW BEGIN INSERT INTO log VALUES (CONCAT('child;', NEW.id)); END;;
      CREATE PROCEDURE two(IN n int) BEGIN SELECT n; SELECT n * 2; END;;
      CREATE FUNCTION plus_one(n int) RETURNS int DETERMINISTIC BEGIN RETURN n + 1; END;;
      CREATE EVENT nightly ON SCHEDULE EVERY 1 DAY STARTS '2030-01-01 00:00:00' DISABLE DO BEGIN DELETE FROM log; END;;
      DELIMITER ;`)
    if (name === 'MariaDB') await run('CREATE SEQUENCE tickets START WITH 50; SELECT NEXTVAL(tickets)', 'bk_a')
  }, 30_000)
  afterAll(async () => { await run('DROP DATABASE bk_a; DROP DATABASE bk_b'); await ws.close() })

  it('builds the same database again', async () => {
    const first = await backup('bk_a')
    expect(first.rows).toBe(6)
    expect(first.text).not.toMatch(/DEFINER\s*=/)
    expect(first.text).not.toMatch(/bk_a/)
    await ws.restoreScript('bk_b', pieces(first.text), signal(), () => {})
    expect((await backup('bk_b')).text).toBe(first.text)
    expect(await checksums('bk_b')).toEqual(await checksums('bk_a'))
    const names = (await ws.catalog('', (s) => s.listObjects('bk_b'))).map((o) => o.name)
    expect(names).toEqual((await ws.catalog('', (s) => s.listObjects('bk_a'))).map((o) => o.name))
    // The trigger did not run while the rows went in, and works afterwards.
    await run("INSERT INTO child VALUES (9, 1)", 'bk_b')
    const log = await ws.run('t', 'SELECT * FROM log', { database: 'bk_b', maxRows: 10, manualCommit: false })
    expect(log.outcomes[0]!.results[0]!.rows).toEqual([['child;9']])
  })

  it('restores what the usual command line tool wrote', async () => {
    const dump = execFileSync('docker', ['exec', container, dumper, '-uroot', '-ptestpw', '--hex-blob', '--routines', '--triggers', 'bk_a'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1e8 })
    await run('DROP DATABASE bk_b; CREATE DATABASE bk_b')
    await ws.restoreScript('bk_b', pieces(dump), signal(), () => {})
    expect(await checksums('bk_b')).toEqual(await checksums('bk_a'))
  })

  it('stops at an error, says where, and never leaves the chosen database', async () => {
    await expect(ws.restoreScript('bk_b', pieces('CREATE TABLE fine (a int); INSERT INTO nope VALUES (1); CREATE TABLE never (a int)'), signal(), () => {}))
      .rejects.toMatchObject({ info: { detail: expect.stringMatching(/statement 2 in the file\. The statement before it already ran/) } })
    await expect(ws.restoreScript('bk_b', pieces('USE bk_a; DROP TABLE child'), signal(), () => {})).rejects.toThrow(/for the database bk_a, not bk_b/)
    const stop = new AbortController()
    const slow = ws.restoreScript('bk_b', pieces('DO SLEEP(30)'), stop.signal, () => {})
    setTimeout(() => stop.abort(), 400)
    const at = Date.now()
    await expect(slow).rejects.toThrow()
    expect(Date.now() - at).toBeLessThan(5000)
  })
})

describe('PostgreSQL backup', () => {
  let folder: string
  let ws: Workspace
  const path = process.env['PATH']
  const run = async (sql: string, database = 'postgres', key = database): Promise<unknown[][]> => {
    const report = await ws.run(key, sql, { database, maxRows: 10, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(failed.error!.message)
    return report.outcomes.at(-1)!.results[0]?.rows ?? []
  }
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), 'pg-'))
    // The programs inside the test server always match its version.
    for (const tool of ['pg_dump', 'psql']) {
      const file = join(folder, tool)
      await writeFile(file, `#!/bin/sh\nexec docker exec -i -e PGHOST -e PGUSER -e PGDATABASE -e PGPASSWORD -e PGSSLMODE -e PGOPTIONS -e PGPORT=5432 tests-postgres-1 ${tool} "$@"\n`)
      await chmod(file, 0o755)
    }
    process.env['PATH'] = `${folder}:${path}`
    ws = new Workspace(base('postgres', 54321), { password: 'testpw' })
    await run('DROP DATABASE IF EXISTS bk_a')
    await run('DROP DATABASE IF EXISTS bk_b')
    await run('CREATE DATABASE bk_a')
    await run('CREATE DATABASE bk_b')
    await run(`CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE t (id serial PRIMARY KEY, m mood, body text); INSERT INTO t (m, body) VALUES ('ok', E'tab\\t \\\\ ; ''x'''), (NULL, NULL); CREATE VIEW v AS SELECT * FROM t`, 'bk_a')
  }, 30_000)
  afterAll(async () => { process.env['PATH'] = path; await ws.close(); await rm(folder, { recursive: true, force: true }) })

  it('goes through pg_dump and psql', async () => {
    const file = join(folder, 'a.sql')
    await ws.backupPostgres('bk_a', createWriteStream(file), signal())
    expect(await readFile(file, 'utf8')).toMatch(/CREATE TYPE public\.mood/)
    await ws.restorePostgres('bk_b', createReadStream(file), signal())
    expect(await run('SELECT * FROM v ORDER BY id', 'bk_b')).toEqual(await run('SELECT * FROM v ORDER BY id', 'bk_a'))
    expect(await run("INSERT INTO t (m) VALUES ('ok') RETURNING id", 'bk_b')).toEqual([['3']])
    // A second time everything is there already, and one transaction means nothing is added twice.
    await expect(ws.restorePostgres('bk_b', createReadStream(file), signal())).rejects.toThrow(/already exists/)
    await expect(ws.backupPostgres('missing', createWriteStream(join(folder, 'b.sql')), signal())).rejects.toThrow(/does not exist/)
  })

  it('says when pg_dump is too old', async () => {
    const old = join(folder, 'pg_dump')
    process.env['PATH'] = folder
    await writeFile(old, '#!/bin/sh\necho "pg_dump (PostgreSQL) 9.6"\n')
    await expect(ws.backupPostgres('bk_a', createWriteStream(join(folder, 'c.sql')), signal())).rejects.toThrow(/at least as new/)
  })
})
