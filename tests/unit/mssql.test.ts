import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cloudOf, entraToken, forgetEntra, makers, readEntraError } from '../../src/core/entra'
import { signInFor } from '../../src/core/mssql'
import { parseProfile } from '../../src/main/validate'
import { mssqlOptions, windowsAccount, writeMssqlOptions, type MssqlOptions } from '../../src/shared/mssql'
import { canBeOpen, type ConnectionProfile } from '../../src/shared/types'
import { parseConnectionUrl } from '../../src/shared/url'

const profile = (options: MssqlOptions, more: Partial<ConnectionProfile> = {}): ConnectionProfile => parseProfile({
  id: 'a', name: 'a', engine: 'mssql', host: 'shop.database.windows.net', port: 1433, user: 'asha', database: '', environment: 'development', readOnly: false, options: writeMssqlOptions(options),
  tls: { mode: 'verify' }, connectTimeoutMs: 10_000, statementTimeoutMs: 0, ...more,
})
const later = (): number => Date.now() + 3_600_000

describe('signing in to SQL Server', () => {
  const own = { ...makers }
  beforeEach(forgetEntra)
  afterEach(() => { Object.assign(makers, own) })

  it('reads its settings, and a named instance behind the host', () => {
    expect(writeMssqlOptions({ signin: 'sql', tenant: '', instance: 'SALES' })).toBe('instance=SALES')
    expect(profile({ signin: 'windows' }, { host: 'db1\\SQLEXPRESS' })).toMatchObject({ host: 'db1', options: 'signin=windows&instance=SQLEXPRESS' })
    expect(profile({ signin: 'sql' })).not.toHaveProperty('options')
    expect(() => mssqlOptions('signin=magic')).toThrow('is not a way to sign in')
    expect(() => mssqlOptions('tenant=a%20%26%20b')).toThrow('directory')
    expect(() => profile({ signin: 'app' })).toThrow('Enter the directory')
    expect(['SHOP\\asha', 'asha@shop.example', '.\\asha'].map(windowsAccount)).toEqual([{ domain: 'SHOP', userName: 'asha' }, { domain: '', userName: 'asha@shop.example' }, { domain: '', userName: 'asha' }])
    expect([profile({ signin: 'browser' }), profile({ signin: 'cli' }), profile({ signin: 'windows' }), profile({})].map(canBeOpen)).toEqual([true, true, false, false])
  })

  it('understands the settings of other programs', () => {
    expect(parseConnectionUrl('Server=db1\\SALES;Database=shop;Integrated Security=SSPI;User ID=SHOP\\asha')).toMatchObject({ host: 'db1', database: 'shop', user: 'SHOP\\asha', options: 'signin=windows&instance=SALES' })
    expect(parseConnectionUrl('Server=db1\\SALES,1500;Database=shop')).toMatchObject({ host: 'db1', port: 1500 })
    expect(parseConnectionUrl('Server=db1\\SALES,1500;Database=shop')).not.toHaveProperty('options')
    expect(parseConnectionUrl('jdbc:sqlserver://db1;instanceName=SALES;integratedSecurity=true;authenticationScheme=NTLM;domain=SHOP;user=asha')).toMatchObject({ user: 'SHOP\\asha', options: 'signin=windows&instance=SALES' })
    expect(parseConnectionUrl('Server=tcp:x.database.windows.net,1433;Database=shop;Authentication=Active Directory Interactive;Encrypt=True')).toMatchObject({ options: 'signin=browser', tls: { mode: 'verify' } })
    expect(parseConnectionUrl('Server=x.database.windows.net;Authentication="Active Directory Default"')).toMatchObject({ options: 'signin=cli' })
  })

  it('gives the driver what it needs', async () => {
    expect(await signInFor({ profile: profile({ signin: 'windows' }, { user: 'SHOP\\asha' }), secrets: { password: 'x' } })).toEqual({ type: 'ntlm', options: { domain: 'SHOP', userName: 'asha', password: 'x' } })
    makers.cli = async (resource, tenant) => ({ token: `${resource}|${tenant}`, expiresOnTimestamp: later() })
    expect(await signInFor({ profile: profile({ signin: 'cli', tenant: 'shop.example' }), secrets: {} })).toEqual({ type: 'azure-active-directory-access-token', options: { token: 'https://database.windows.net/|shop.example' } })
    await expect(signInFor({ profile: profile({ signin: 'cli' }, { tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' } }), secrets: {} })).rejects.toThrow('needs an encrypted connection')
  })

  it('opens the browser once for several connections, and again when the access ends', async () => {
    let opened = 0
    let until = later()
    makers.browser = async (_tenant, user) => ({ getToken: async (scope) => { opened++; await new Promise((r) => setTimeout(r, 10)); return { token: `${user} ${scope} ${opened}`, expiresOnTimestamp: until } } })
    const p = profile({ signin: 'browser' })
    until = Date.now() + 1000
    expect(await Promise.all([entraToken(p, {}), entraToken(p, {})])).toEqual(Array(2).fill('asha https://database.windows.net/.default 1'))
    until = later()
    expect(await entraToken(p, {})).toMatch(/ 2$/)
    expect(await entraToken(p, {})).toMatch(/ 2$/)
    expect(await entraToken(profile({ signin: 'browser' }, { user: 'ben' }), {})).toMatch(/^ben .* 3$/)
  })

  it('says why Microsoft refused, and asks again the next time', async () => {
    let tries = 0
    makers.app = async () => { tries++; return { getToken: async () => { throw new Error('invalid_client: 7000215 - [2026]: AADSTS7000215: Invalid client secret provided. Trace ID: 1 Timestamp: x') } } }
    const p = profile({ signin: 'app', tenant: 'shop.example' })
    for (let i = 0; i < 2; i++) await expect(entraToken(p, { password: 's' })).rejects.toMatchObject({ info: { code: 'AUTHENTICATION_FAILED', detail: 'AADSTS7000215: Invalid client secret provided.' } })
    expect(tries).toBe(2)
    await expect(entraToken(p, {})).rejects.toThrow('Enter the directory')
    expect(readEntraError(new Error('AADSTS90002: Tenant x not found')).message).toContain('no Microsoft Entra directory')
    expect(cloudOf('x.database.usgovcloudapi.net').authority).toContain('microsoftonline.us')
  })
})
