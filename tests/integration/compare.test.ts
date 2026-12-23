import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Workspace } from '../../src/core/workspace'
import { compareSchemas, migrationScript } from '../../src/shared/compare'
import type { ConnectionProfile } from '../../src/shared/types'

const SOURCE = {
  mysql: `
    CREATE TABLE parent (id bigint unsigned AUTO_INCREMENT PRIMARY KEY, code varchar(100) NOT NULL DEFAULT 'a, b\`' COMMENT 'it''s, here', body text, twice int GENERATED ALWAYS AS (length(code) * 2) STORED, UNIQUE KEY by_code (code(20)), FULLTEXT KEY words (body)) COMMENT='Parents' AUTO_INCREMENT=500;
    CREATE TABLE child (id int NOT NULL, first int, parent_id bigint unsigned, state enum('a','b;c') NOT NULL, seen timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (id, state), KEY newest (seen, first), CONSTRAINT up FOREIGN KEY (parent_id) REFERENCES parent (id) ON DELETE CASCADE, CONSTRAINT positive CHECK (id > 0));
    CREATE TABLE a_new (id int PRIMARY KEY, z bigint, CONSTRAINT to_z FOREIGN KEY (z) REFERENCES z_new (id));
    CREATE TABLE z_new (id bigint PRIMARY KEY);
    CREATE TABLE words (id int PRIMARY KEY, w varchar(20), t text) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
    CREATE TABLE same (id int PRIMARY KEY);`,
  postgres: `
    CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy'); CREATE TYPE size AS ENUM ('s', 'm');
    CREATE TABLE parent (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code varchar(100) NOT NULL DEFAULT 'it''s', len int GENERATED ALWAYS AS (length(code)) STORED, m mood DEFAULT 'happy', UNIQUE (code));
    COMMENT ON COLUMN parent.code IS 'The code';
    CREATE TABLE child (id serial PRIMARY KEY, n bigint DEFAULT 5, parent_id bigint, tags text[] NOT NULL DEFAULT '{}', CONSTRAINT up FOREIGN KEY (parent_id) REFERENCES parent (id) ON DELETE CASCADE, CONSTRAINT positive CHECK (n > 0));
    CREATE INDEX part ON child (lower(tags[1])) WHERE n > 1;
    CREATE TABLE a_new (id bigserial PRIMARY KEY, s size, "Z z" int);
    CREATE TABLE z_new (id int PRIMARY KEY, a bigint REFERENCES a_new (id));
    CREATE INDEX on_new ON a_new USING hash ("Z z");
    CREATE TABLE same (id int PRIMARY KEY);`,
}
const TARGET = {
  mysql: `
    CREATE TABLE parent (id int AUTO_INCREMENT PRIMARY KEY, code varchar(50), gone int, UNIQUE KEY by_code (code));
    CREATE TABLE child (id int NOT NULL PRIMARY KEY, parent_id int, state varchar(5) NOT NULL, KEY newest (id, parent_id), CONSTRAINT up FOREIGN KEY (parent_id) REFERENCES parent (id));
    CREATE TABLE words (id int PRIMARY KEY, w varchar(20), t text) DEFAULT CHARSET=latin1;
    CREATE TABLE same (id int PRIMARY KEY) AUTO_INCREMENT=9;
    CREATE TABLE old_a (id int PRIMARY KEY); CREATE TABLE old_b (a int, CONSTRAINT old_key FOREIGN KEY (a) REFERENCES old_a (id));
    INSERT INTO parent (id, code) VALUES (1, 'kept'); INSERT INTO child VALUES (1, 1, 'a'); INSERT INTO words VALUES (1, 'caf\u00e9', 'x');`,
  postgres: `
    CREATE TYPE mood AS ENUM ('ok');
    CREATE TABLE parent (id int PRIMARY KEY, code text, len int GENERATED ALWAYS AS (1) STORED, gone int);
    CREATE TABLE child (id serial PRIMARY KEY, n int DEFAULT 3 NOT NULL, parent_id int, CONSTRAINT up FOREIGN KEY (parent_id) REFERENCES parent (id));
    CREATE INDEX part ON child (n);
    CREATE TABLE same (id int PRIMARY KEY);
    CREATE TABLE old_a (id int PRIMARY KEY); CREATE TABLE old_b (a int REFERENCES old_a (id));
    INSERT INTO parent (id, code) VALUES (1, 'kept'); INSERT INTO child (parent_id) VALUES (1);`,
}

describe.each([['MySQL', 'mysql', 33061], ['MariaDB', 'mysql', 33062], ['PostgreSQL', 'postgres', 54321]] as const)('comparing on %s', (_name, engine, port) => {
  const profile: ConnectionProfile = {
    id: 'x', name: 'test', engine, host: '127.0.0.1', port, user: engine === 'mysql' ? 'root' : 'postgres', database: engine === 'mysql' ? '' : 'shop', environment: 'development', readOnly: false,
    tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'password', keyPath: '' }, connectTimeoutMs: 8000, statementTimeoutMs: 60_000,
  }
  const ws = new Workspace(profile, { password: 'testpw' })
  const pg = engine === 'postgres'
  const run = async (script: string): Promise<string[]> => {
    const report = await ws.run('t', script, { database: '', maxRows: 10, manualCommit: false })
    const failed = report.outcomes.find((o) => o.error)
    if (failed) throw new Error(`${failed.error!.message}\n${failed.sql}`)
    return (report.outcomes.at(-1)!.results[0]!.rows[0] ?? []) as string[]
  }
  const enter = (schema: string): string => (pg ? `SET search_path TO ${schema};` : `USE ${schema};`)
  const clean = pg ? 'DROP SCHEMA IF EXISTS cmp_a CASCADE; DROP SCHEMA IF EXISTS cmp_b CASCADE;' : 'DROP DATABASE IF EXISTS cmp_a; DROP DATABASE IF EXISTS cmp_b;'
  const compare = async () => compareSchemas(await ws.shape('', 'cmp_a'), await ws.shape('', 'cmp_b'))
  beforeAll(async () => {
    await run(`${clean} CREATE ${pg ? 'SCHEMA' : 'DATABASE'} cmp_a; CREATE ${pg ? 'SCHEMA' : 'DATABASE'} cmp_b;`)
    // MySQL needs the table a key points at first, so the script turns that check off.
    await run(`${enter('cmp_a')} ${pg ? '' : 'SET foreign_key_checks = 0;'} ${SOURCE[engine]} ${pg ? '' : 'SET foreign_key_checks = 1;'}`)
    await run(`${enter('cmp_b')} ${TARGET[engine]}`)
  }, 30_000)
  afterAll(async () => { await run(clean); await ws.close() })

  it('writes SQL that makes one like the other and keeps the rows', async () => {
    const diffs = await compare()
    const at = (name: string) => diffs.find((d) => d.kind === 'table' && d.name === name)
    expect(at('same')).toBeUndefined()
    expect(at('a_new')).toMatchObject({ status: 'missing', loses: false })
    expect(at('old_a')).toMatchObject({ status: 'extra', loses: true })
    expect(at('parent')).toMatchObject({ status: 'different', loses: true })
    expect(at('parent')!.notes).toContain('Column gone is extra')
    expect(at('child')).toMatchObject({ status: 'different', loses: false })

    await run(`${enter('cmp_b')} ${migrationScript(diffs, 'cmp_b', pg ? 'PostgreSQL' : 'MySQL')}`)
    expect(await compare()).toEqual([])
    expect(await run(`${enter('cmp_b')} SELECT p.code, c.id FROM parent p JOIN child c ON c.parent_id = p.id`)).toEqual(['kept', '1'])
    if (!pg) expect(await run('SELECT w FROM cmp_b.words')).toEqual(['café'])
  })
})
