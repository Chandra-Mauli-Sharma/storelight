import { expect, it } from 'vitest'
import { DbError, toErrorInfo, whyNotConnected } from '../../src/core/errors'
import { columnsOfTables } from '../../src/shared/names'
import type { Engine } from '../../src/shared/types'

const failure = (message: string, code?: string): Error => Object.assign(new Error(message), code ? { code } : {})
const said = (error: unknown, engine: Engine, port: number) => toErrorInfo(whyNotConnected(error, engine, port))

it('says that another kind of server answers', () => {
  expect(said(failure('There was an error establishing an SSL connection'), 'postgres', 3306)).toMatchObject({
    message: 'What answers on port 3306 does not speak like PostgreSQL, or does not take an encrypted connection. Port 3306 is usually MySQL. The usual port of PostgreSQL is 5432.',
    detail: 'There was an error establishing an SSL connection',
  })
  expect(said(failure('Parse Error: Expected HTTP/', 'HPE_INVALID_CONSTANT'), 'clickhouse', 8123).message).toBe('What answers on port 8123 does not speak like ClickHouse, or does not take an encrypted connection.')
  expect(said(failure('read ECONNRESET', 'ECONNRESET'), 'redis', 5432).message).toBe('The server closed the connection. Port 5432 is usually PostgreSQL. The usual port of Redis is 6379.')
  expect(said(failure('timeout expired'), 'postgres', 5432)).toMatchObject({ code: 'ETIMEDOUT', message: 'The server did not answer in time. It may be behind a VPN or a firewall.' })
})

it('says that a server of another kind waits in silence, and that a password is missing', () => {
  expect(said(failure('The server sent no greeting in time'), 'mysql', 5432).message).toBe('What answers on port 5432 does not speak like MySQL, or does not take an encrypted connection. Port 5432 is usually PostgreSQL. The usual port of MySQL is 3306.')
  expect(said(failure('SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a non-empty string'), 'postgres', 5432)).toMatchObject({ code: '28P01', message: 'The server wants a password, and none was given.' })
})

it('says that the sign-in is wrong, with what the server said', () => {
  expect(said(failure('password authentication failed for user "ana"', '28P01'), 'postgres', 5432)).toMatchObject({ code: '28P01', message: 'The server did not accept this user and password. It says: password authentication failed for user "ana"' })
})

it('leaves every other failure as it is', () => {
  for (const error of [new DbError('This connection is closed.', { code: 'CLOSED' }), failure('connect ECONNREFUSED', 'ECONNREFUSED'), failure('read ECONNRESET', 'ECONNRESET')]) expect(whyNotConnected(error, 'postgres', 5432)).toBe(error)
  const file = failure('file is not a database')
  expect(whyNotConnected(file, 'sqlite', 1)).toBe(file)
})

it('names the columns of the tables in a statement', () => {
  const table = (name: string, columns: string[]) => ({ schema: 'main', name, columns: columns.map((c) => ({ name: c, type: 'text' })) })
  const catalog = { main: 'main', schemas: ['main'], tables: [table('orders', ['id', 'placed_at']), table('customers', ['id', 'city'])] } as never
  expect(columnsOfTables('SELECT o.created_at FROM orders o JOIN customers c ON c.id = o.id', 'sqlite', catalog)).toEqual([{ table: 'orders', columns: ['id', 'placed_at'] }, { table: 'customers', columns: ['id', 'city'] }])
})
