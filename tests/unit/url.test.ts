import { describe, expect, it } from 'vitest'
import { parseConnectionUrl } from '../../src/shared/url'

const base = { engine: 'mysql', host: 'db.example.com', port: 3306, user: 'app', password: 'secret', database: 'shop', tls: {} }

describe('connection URLs', () => {
  it.each([
    ['mysql://app:secret@db.example.com:3306/shop', base],
    ['  mysql://app:secret@db.example.com/shop\n', base],
    ['mariadb://app:secret@db.example.com/shop', base],
    ['mysql2://app:secret@db.example.com/shop?charset=utf8mb4', base],
    ['mysql+pymysql://app:secret@db.example.com/shop', base],
    ['DATABASE_URL="mysql://app:secret@db.example.com/shop"', base],
    ["export DATABASE_URL='mysql://app:secret@db.example.com/shop'", base],
    ['jdbc:mysql://db.example.com:3306/shop?user=app&password=secret', base],
    ['postgres://app:secret@db.example.com/shop', { ...base, engine: 'postgres', port: 5432 }],
    ['postgresql+psycopg2://app:secret@db.example.com:6543/shop', { ...base, engine: 'postgres', port: 6543 }],
  ])('reads %s', (text, expected) => {
    expect(parseConnectionUrl(text)).toEqual(expected)
  })

  it.each([
    ['p%40ss%2Fw', 'p@ss/w'], ['p@ss', 'p@ss'], ['a/b?c#d@e', 'a/b?c#d@e'], ['12/3', '12/3'], ['12#3', '12#3'], ['100%', '100%'], ['a:b', 'a:b'],
  ])('reads the password %s', (written, password) => {
    expect(parseConnectionUrl(`mysql://app:${written}@db.example.com/shop`)).toEqual({ ...base, password })
  })

  it('leaves out what the URL does not say', () => {
    expect(parseConnectionUrl('postgres://localhost')).toEqual({ engine: 'postgres', host: 'localhost', port: 5432, database: '', tls: {} })
    expect(parseConnectionUrl('mysql://app@localhost/')).toEqual({ engine: 'mysql', host: 'localhost', port: 3306, user: 'app', database: '', tls: {} })
  })

  it('reads IPv6 hosts and user names with an @', () => {
    expect(parseConnectionUrl('postgres://app@[::1]:5433/x')).toMatchObject({ host: '::1', port: 5433, user: 'app' })
    expect(parseConnectionUrl('mysql://app@server:secret@db.example.com/shop')).toMatchObject({ user: 'app@server', password: 'secret', host: 'db.example.com' })
    expect(parseConnectionUrl('jdbc:postgresql://db.example.com/shop?user=app@server&password=x')).toMatchObject({ user: 'app@server', host: 'db.example.com' })
  })

  it.each([
    ['sslmode=disable', { mode: 'disable' }], ['sslmode=require', { mode: 'require' }], ['sslmode=verify-full&sslrootcert=/ca.pem', { mode: 'verify', caPath: '/ca.pem' }],
    ['ssl-mode=REQUIRED', { mode: 'require' }], ['sslMode=VERIFY_IDENTITY', { mode: 'verify' }], ['useSSL=false', { mode: 'disable' }], ['ssl=true', { mode: 'require' }],
    ['sslmode=nonsense', {}],
  ])('reads the encryption setting %s', (query, tls) => {
    expect(parseConnectionUrl(`postgres://app@localhost/x?${query}`)?.tls).toEqual(tls)
  })

  it.each([
    ['sqlserver://app:secret@db.example.com/shop', {}], ['mssql+pyodbc://app:secret@db.example.com:1433/shop', {}],
    ['jdbc:sqlserver://db.example.com:1433;databaseName=shop;user=app;password=secret;encrypt=true;trustServerCertificate=true', { mode: 'require' }],
    ['Server=tcp:db.example.com,1433;Initial Catalog=shop;User ID=app;Password=secret;Encrypt=True;', { mode: 'verify' }],
    ['ConnectionString="Data Source=db.example.com;Database=shop;UID=app;PWD=secret;Encrypt=False"', { mode: 'prefer' }],
    ['Driver={ODBC Driver 18 for SQL Server};Server=db.example.com,1433;Database=shop;UID=app;PWD={secret}', {}],
  ])('reads the SQL Server connection %s', (text, tls) => {
    expect(parseConnectionUrl(text)).toEqual({ ...base, engine: 'mssql', port: 1433, tls })
  })
  it('reads a password with a semicolon and an instance name', () => {
    expect(parseConnectionUrl('Server=.\\SQLEXPRESS,1500;User Id=sa;Password="a;b""c"')).toMatchObject({ host: 'localhost', port: 1500, password: 'a;b"c' })
    expect(parseConnectionUrl('Server=here')).toMatchObject({ engine: 'mssql', host: 'here', database: '' })
  })

  it.each(['', 'localhost', 'db.example.com:3306', 'https://example.com', 'couchbase://a:b@c/d', 'mysql://', 'mysql:///shop', 'postgres://a:b@one:1,two:2/x', 'mysql://a:b@host:99999/x', 'mysql://a b/x'])(
    'refuses %j', (text) => expect(parseConnectionUrl(text)).toBeNull())
})
