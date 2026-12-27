import { createSocket, type Socket } from 'node:dgram'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { forgetEntra, makers } from '../../src/core/entra'
import { MssqlSession } from '../../src/core/mssql'
import type { ConnectionProfile } from '../../src/shared/types'
import { FakeWindowsSql } from '../tdsServer'

const profile = (port: number, more: Partial<ConnectionProfile> = {}): ConnectionProfile => ({
  id: 'x', name: 'x', engine: 'mssql', host: '127.0.0.1', port, user: 'sa', database: '', environment: 'development', readOnly: false,
  tls: { mode: 'require', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0, ...more,
})
const PASSWORD = process.env['MSSQL_PASSWORD'] ?? 'Test-pw-1'

describe('Signing in to SQL Server', () => {
  const windows = new FakeWindowsSql()
  let browser: Socket
  const own = { ...makers }
  beforeAll(async () => {
    await windows.start()
    // What the SQL Server Browser service of a Windows server answers.
    browser = createSocket('udp4')
    browser.on('message', (_m, from) => {
      const text = Buffer.from('ServerName;DB1;InstanceName;SALES;IsClustered;No;Version;16.0.1000.6;tcp;14331;;ServerName;DB1;InstanceName;QUIET;IsClustered;No;Version;16.0.1000.6;;')
      browser.send(Buffer.concat([Buffer.from([5, text.length & 255, text.length >> 8]), text]), from.port, from.address)
    })
    await new Promise<void>((r) => browser.bind(1434, '127.0.0.1', r))
  })
  afterAll(async () => { Object.assign(makers, own); forgetEntra(); browser.close(); await windows.stop() })

  it('sends a Windows account, and never its password', async () => {
    const session = await MssqlSession.open({ profile: profile(windows.port, { user: 'SHOP\\asha', options: 'signin=windows', tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' } }), secrets: { password: 'secret' }, database: '' })
    expect(windows.seen).toEqual([{ domain: 'SHOP', user: 'asha', answered: true }])
    await session.close()
  })

  it('finds the port of a named instance', async () => {
    const session = await MssqlSession.open({ profile: profile(1, { options: 'instance=sales' }), secrets: { password: PASSWORD }, database: '' })
    expect((await session.execute('SELECT 1 AS n', { maxRows: 10 }))[0]!.rows).toEqual([['1']])
    await session.close()
    await expect(MssqlSession.open({ profile: profile(1, { options: 'instance=GONE' }), secrets: { password: PASSWORD }, database: '' })).rejects.toThrow('There is no instance GONE')
    await expect(MssqlSession.open({ profile: profile(1, { options: 'instance=SALES' }), secrets: {}, database: '', dial: async () => { throw new Error('no') } })).rejects.toThrow('through a tunnel')
  })

  it('says it when a server does not know Microsoft Entra', async () => {
    makers.cli = async () => ({ token: 'eyJhbGciOiJub25lIn0.e30.', expiresOnTimestamp: Date.now() + 3_600_000 })
    await expect(MssqlSession.open({ profile: profile(14331, { options: 'signin=cli', user: '' }), secrets: {}, database: '' })).rejects.toThrow('this server did not let you in')
  })
})
