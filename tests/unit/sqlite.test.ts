import { expect, it } from 'vitest'
import { aiReadObjection, judge, literal, splitStatements } from '../../src/shared/sql'
import { parseConnectionUrl } from '../../src/shared/url'

it('splits SQLite scripts around triggers and quoted names', () => {
  const trigger = `CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE a SET x = CASE WHEN 1 THEN 2 END; DELETE FROM b; END`
  expect(splitStatements(`BEGIN; ${trigger}; SELECT [a;b], \`c;d\`, '\\'; COMMIT; SELECT $x; /* a /* b */ SELECT 2`, 'sqlite').map((s) => s.sql)).toEqual([
    'BEGIN', trigger, "SELECT [a;b], `c;d`, '\\'", 'COMMIT', 'SELECT $x', '/* a /* b */ SELECT 2',
  ])
})

it('knows which PRAGMAs only look', () => {
  const effect = (sql: string) => judge(sql, 'sqlite').effect
  expect(['PRAGMA table_info(orders)', 'PRAGMA user_version', 'PRAGMA main.journal_mode', 'EXPLAIN QUERY PLAN DELETE FROM a'].map(effect)).toEqual(['read', 'read', 'read', 'read'])
  expect(['PRAGMA user_version = 3', 'PRAGMA journal_mode(wal)', 'PRAGMA main.user_version = 3'].map(effect)).toEqual(['session', 'session', 'session'])
  expect(effect('PRAGMA wal_checkpoint')).toBe('write')
  expect(aiReadObjection("ATTACH 'x.db' AS x", 'sqlite')).toMatch(/not a read/)
  expect(aiReadObjection('PRAGMA query_only = 0', 'sqlite')).toMatch(/not a read/)
})

it('writes values that SQLite reads back the same', () => {
  expect(literal("it's \\", 'text', 'sqlite')).toBe("'it''s \\'")
  expect(literal('n/a', 'number', 'sqlite')).toBe("'n/a'")
  expect(literal('1); DROP TABLE a', 'number', 'sqlite')).toBe("'1); DROP TABLE a'")
  expect(literal('0x00ff', 'binary', 'sqlite')).toBe("x'00ff'")
})

it.each([
  ['sqlite:///Users/me/app.db', '/Users/me/app.db'],
  ['DATABASE_URL="sqlite:////Users/me/my%20app.sqlite3"', '/Users/me/my app.sqlite3'],
  ['jdbc:sqlite:/data/app.db', '/data/app.db'],
  ['sqlite:///C:/data/app.db', 'C:/data/app.db'],
  ['/Users/me/app.sqlite', '/Users/me/app.sqlite'],
  ['~/app.db', '~/app.db'],
])('reads the file from %s', (text, file) => {
  expect(parseConnectionUrl(text)).toMatchObject({ engine: 'sqlite', file })
})
it('does not take any path for a database', () => {
  expect(parseConnectionUrl('/Users/me/notes.txt')).toBeNull()
  expect(parseConnectionUrl('sqlite://app.db')).toBeNull()
})
