import { describe, expect, it } from 'vitest'
import { cleanRemote, remoteName, remoteOf } from '../../src/shared/remoteSqlite'
import { parseProfile } from '../../src/main/validate'
import { parseConnectionUrl } from '../../src/shared/url'

describe('the address of a SQLite database on the web', () => {
  it('tells a server from a file', () => {
    for (const file of ['/data/shop.sqlite', '~/shop.db', 'C:\\shop.db', '', undefined, 'd1://only-one']) expect(remoteOf(file)).toBeNull()
    expect(remoteOf('libsql://shop-me.turso.io')).toMatchObject({ kind: 'libsql', host: 'shop-me.turso.io', port: 443, encrypted: true, path: '' })
    expect(remoteOf('libsql://127.0.0.1:8080?tls=0')).toMatchObject({ host: '127.0.0.1', port: 8080, encrypted: false })
    expect(remoteOf('http://[::1]:8080/dev/')).toMatchObject({ host: '::1', port: 8080, encrypted: false, path: '/dev' })
    expect(remoteOf('d1://acc/base')).toMatchObject({ kind: 'd1', host: 'api.cloudflare.com', port: 443, encrypted: true, account: 'acc', database: 'base' })
  })

  it('never keeps a token or a user in it', () => {
    expect(cleanRemote('libsql://me:secret@shop-me.turso.io/?authToken=secret')).toBe('libsql://shop-me.turso.io')
    expect(cleanRemote('https://shop-me.turso.io?authToken=secret#x')).toBe('libsql://shop-me.turso.io')
    expect(cleanRemote('ws://localhost:8080')).toBe('http://localhost:8080')
    expect(cleanRemote('d1://acc/base?token=secret')).toBe('d1://acc/base')
    expect(cleanRemote('d1://acc/base?api=http://127.0.0.1:99/x?token=secret')).toBe('d1://acc/base?api=http%3A%2F%2F127.0.0.1%3A99%2Fx')
    expect(() => cleanRemote('d1://acc')).toThrow(/account ID and the database ID/)
    const { file, name, startSql } = parseProfile({
      id: 'x', name: '', engine: 'sqlite', host: '', port: 1, user: '', database: '', environment: 'development', readOnly: false, file: 'libsql://shop-me.aws-us-east-1.turso.io?authToken=secret', startSql: 'PRAGMA foreign_keys = ON',
      tls: { mode: 'prefer', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'key', keyPath: '' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0,
    })
    expect({ file, name, startSql }).toEqual({ file: 'libsql://shop-me.aws-us-east-1.turso.io', name: 'shop-me', startSql: undefined })
  })

  it('is read when it is pasted, with its token beside it', () => {
    expect(parseConnectionUrl('TURSO_DATABASE_URL="libsql://shop-me.turso.io?authToken=abc.def"')).toMatchObject({ engine: 'sqlite', file: 'libsql://shop-me.turso.io', password: 'abc.def' })
    expect(parseConnectionUrl('https://shop-me.turso.io')).toMatchObject({ engine: 'sqlite', file: 'libsql://shop-me.turso.io' })
    expect(parseConnectionUrl('https://example.com/page')).toBeNull()
    expect(remoteName(remoteOf('d1://acc/12345678-aaaa')!)).toBe('D1 12345678')
  })
})
