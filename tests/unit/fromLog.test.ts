import { expect, it } from 'vitest'
import { fillIn, fromLog, readValues } from '../../src/shared/fromLog'

it('reads lists of values as apps write them', () => {
  expect(readValues(`(5, 'it''s', None, True, Decimal('1.50'), datetime.date(2024, 2, 9))`)).toEqual([5, "it's", null, true, '1.50', '2024-02-09'])
  expect(readValues('[5,"a \\"b\\"",null,false,-2.5]')).toEqual([5, 'a "b"', null, false, -2.5])
  expect(readValues('()')).toEqual([])
})

it('fills in every kind of place, and leaves text and casts alone', () => {
  expect(fillIn(`SELECT '?' AS q, a::text FROM t WHERE id = ? AND n = ? -- why?`, [5, "o'k"], {}, 'postgres')).toEqual({ sql: `SELECT '?' AS q, a::text FROM t WHERE id = 5 AND n = 'o''k' -- why?`, filled: 2, open: 0 })
  expect(fillIn('SELECT * FROM t WHERE a = $2 AND b = $1 AND c = $3', [1, null], {}, 'postgres')).toEqual({ sql: 'SELECT * FROM t WHERE a = NULL AND b = 1 AND c = $3', filled: 2, open: 1 })
  expect(fillIn('SELECT * FROM t WHERE a = %(x)s AND b = :y AND t > :later', [], { x: true, y: 'z' }, 'mysql').sql).toBe("SELECT * FROM t WHERE a = TRUE AND b = 'z' AND t > :later")
  expect(fillIn('SELECT * FROM t WHERE a = @p0 AND b = @p1', [7, false], {}, 'mssql').sql).toBe('SELECT * FROM t WHERE a = 7 AND b = 0')
})

it('reads a query out of the logs of apps and servers', () => {
  expect(fromLog(`  User Load (0.4ms)  SELECT "users".* FROM "users" WHERE "users"."email" = $1 LIMIT $2  [["email", "a@b.in"], ["LIMIT", 1]]`, 'postgres'))
    .toEqual({ from: 'Rails log', sql: `SELECT "users".* FROM "users" WHERE "users"."email" = 'a@b.in' LIMIT 1`, filled: 2, open: 0 })
  expect(fromLog(`2024-05-01 10:00:00 UTC [42] ERROR:  column "nam" does not exist at character 8\n2024-05-01 10:00:00 UTC [42] STATEMENT:  SELECT nam FROM people WHERE id = $1\n2024-05-01 10:00:00 UTC [42] DETAIL:  parameters: $1 = '7'`, 'postgres'))
    .toEqual({ from: 'PostgreSQL log', sql: `SELECT nam FROM people WHERE id = '7'`, filled: 1, open: 0, error: 'column "nam" does not exist at character 8' })
  expect(fromLog(`Hibernate: select o.id from orders o where o.customer_id=? and o.state=?\n2024-05-01 TRACE o.h.t.d.sql.BasicBinder - binding parameter [1] as [BIGINT] - [12]\n2024-05-01 TRACE o.h.t.d.sql.BasicBinder - binding parameter [2] as [VARCHAR] - [paid]`, 'mysql'))
    .toMatchObject({ from: 'Hibernate log', sql: `select o.id from orders o where o.customer_id=12 and o.state='paid'`, filled: 2 })
  expect(fromLog(`(0.002) SELECT "shop_order"."id" FROM "shop_order" WHERE ("shop_order"."day" >= %s AND "shop_order"."paid" = %s); args=(datetime.date(2024, 1, 2), True); alias=default`, 'postgres'))
    .toMatchObject({ from: 'Django log', sql: `SELECT "shop_order"."id" FROM "shop_order" WHERE ("shop_order"."day" >= '2024-01-02' AND "shop_order"."paid" = TRUE)`, filled: 2 })
  expect(fromLog('prisma:query SELECT "public"."User"."id" FROM "public"."User" WHERE "public"."User"."id" = $1 LIMIT $2 OFFSET $3\nParams: [5,1,0]', 'postgres'))
    .toMatchObject({ from: 'Prisma log', sql: 'SELECT "public"."User"."id" FROM "public"."User" WHERE "public"."User"."id" = 5 LIMIT 1 OFFSET 0' })
  expect(fromLog("INFO sqlalchemy.engine.Engine SELECT users.id FROM users WHERE users.name = %(name_1)s\nINFO sqlalchemy.engine.Engine [generated in 0.0002s] {'name_1': 'Asha'}", 'postgres'))
    .toMatchObject({ from: 'SQLAlchemy log', sql: "SELECT users.id FROM users WHERE users.name = 'Asha'" })
  expect(fromLog('Executing (default): SELECT `id` FROM `Users` WHERE `id` = ? AND `name` = ?; 5, "Asha"', 'mysql'))
    .toMatchObject({ from: 'Sequelize log', sql: "SELECT `id` FROM `Users` WHERE `id` = 5 AND `name` = 'Asha'" })
  expect(fromLog('query failed: SELECT * FROM t WHERE a = ? AND b = ?\nparams: [1, "x"]', 'sqlite')).toMatchObject({ from: 'a log', sql: "SELECT * FROM t WHERE a = 1 AND b = 'x'" })
})

it('leaves a plain query and other text alone', () => {
  expect(fromLog('SELECT * FROM t WHERE a = 1', 'postgres')).toBeNull()
  expect(fromLog('SELECT * FROM t WHERE a = ?', 'postgres')).toBeNull()
  expect(fromLog('just some words\n[1, 2]', 'postgres')).toBeNull()
  expect(fromLog('', 'postgres')).toBeNull()
})
