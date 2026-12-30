import { generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { Company, type CompanyOptions } from '../../src/server/company'
import { startServer } from '../../src/server/index'
import { Vault } from '../../src/server/vault'
import type { TeamPerson, TeamVisit } from '../../src/shared/team'
import { CLIENT, pretendCompany, SECRET, type Pretend } from '../company'

let company: Pretend
let folder: string
let running: Awaited<ReturnType<typeof startServer>>
let at: string
let told: string
const start = async (more: Partial<CompanyOptions> = {}, reset = ''): Promise<void> => {
  told = ''
  running = await startServer({ folder, host: '127.0.0.1', port: 0, url: '', key: '', pages: join(folder, 'pages'), version: '1', reset, company: { issuer: company.issuer, client: CLIENT, secret: SECRET, name: 'Acme', ...more }, tell: (t) => { told += `${t}\n` } })
  at = `http://127.0.0.1:${running.port}`
}
/** A browser: keeps cookies, and goes where it is sent. */
class Visitor {
  jar = new Map<string, string>()
  async get(url: string): Promise<Response> {
    const r = await fetch(url, { redirect: 'manual', headers: { cookie: [...this.jar].map((c) => c.join('=')).join('; ') } })
    for (const set of r.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(set)!; if (value) this.jar.set(name!, value); else this.jar.delete(name!) }
    return r
  }
  async post(path: string, body: unknown): Promise<{ ok: boolean; value?: unknown; error?: { message: string } }> {
    const r = await fetch(at + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie: [...this.jar].map((c) => c.join('=')).join('; ') }, body: JSON.stringify(body) })
    for (const set of r.headers.getSetCookie()) this.jar.set(...(set.split(';')[0]!.split(/=(.*)/).slice(0, 2) as [string, string]))
    return await r.json() as { ok: boolean }
  }
  async call<T>(name: string, ...args: unknown[]): Promise<T> { const r = await this.post('/api/request', { name, args, page: 'p' }); if (!r.ok) throw new Error(r.error!.message); return r.value as T }
  /** Ends with where the page is. */
  async signIn(): Promise<string> {
    let to = '/auth/start'
    for (let i = 0; i < 5; i++) {
      const next = (await this.get(new URL(to, at).href)).headers.get('location')
      if (!next) break
      to = next
      if (to.startsWith('/') && !to.startsWith('/auth')) return to
    }
    return to
  }
  async me(): Promise<TeamPerson | null> { return (await (await this.get(`${at}/api/me`)).json() as { me: TeamPerson | null }).me }
}
const ASHA = { sub: '1', email: 'Asha@acme.in', name: 'Asha Rao' }

beforeAll(async () => { company = await pretendCompany() })
afterAll(async () => { await company.close() })
beforeEach(async () => {
  company.who = ASHA
  company.spoil = () => {}
  company.keys = null
  folder = await mkdtemp(join(tmpdir(), 'storelight-company-'))
  await mkdir(join(folder, 'pages'))
  await writeFile(join(folder, 'pages', 'index.html'), 'the page')
})
afterEach(async () => { await running?.stop(); await rm(folder, { recursive: true, force: true }) })
const first = async (): Promise<Visitor> => {
  const admin = new Visitor()
  expect(await admin.post('/api/accept', { token: /#invite=([\w-]+)/.exec(told)![1]!, password: 'a long password' })).toMatchObject({ ok: true })
  return admin
}

it('lets in who was invited, and nobody else', async () => {
  await start()
  expect(told).toContain(`${at}/auth/callback`)
  const admin = await first()
  const asha = new Visitor()
  expect(await asha.signIn()).toBe('/#sign-in=unknown')
  expect(await asha.me()).toBeNull()
  await admin.call('invitePerson', 'Asha', 'asha@acme.in', false)
  expect(await asha.signIn()).toBe('/')
  expect(await asha.me()).toMatchObject({ name: 'Asha', email: 'asha@acme.in', state: 'active', admin: false, password: false })
  expect([...asha.jar.keys()]).toEqual(['storelight'])
  expect(await asha.call('teamStatus')).toMatchObject({ company: { name: 'Acme', only: false }, access: {} })

  // The same account with a new address stays the same person. Someone else with the old address does not become them.
  company.who = { ...ASHA, email: 'asha.rao@acme.in' }
  expect(await new Visitor().signIn()).toBe('/')
  company.who = { sub: '2', email: 'asha@acme.in' }
  expect(await new Visitor().signIn()).toBe('/#sign-in=taken')

  const { id } = (await asha.me())!
  // A sign-in with the company ends at once too, and the person may come back.
  const mine = (await admin.call<TeamVisit[]>('allVisits')).filter((v) => v.person === id)
  expect(mine).toHaveLength(2)
  expect(mine[0]).toMatchObject({ company: true })
  await admin.call('endVisits', id)
  expect(await asha.me()).toBeNull()
  company.who = ASHA
  expect(await asha.signIn()).toBe('/')
  await admin.call('changePerson', id, { off: true })
  expect(await asha.me()).toBeNull()
  company.who = ASHA
  expect(await asha.signIn()).toBe('/#sign-in=off')
  await admin.call('changePerson', id, { off: false })
  expect(await asha.signIn()).toBe('/')
  // Nothing about the way there is kept in the open.
  const kept = await readFile(join(folder, 'people.json'), 'utf8')
  expect(kept).not.toContain(SECRET)
})

it('takes in people of a domain, without a right to anything, and no passwords when that is said', async () => {
  await start({ domains: ['acme.in'], only: true })
  const admin = await first()
  const asha = new Visitor()
  expect(await asha.signIn()).toBe('/')
  expect(await asha.me()).toMatchObject({ name: 'Asha Rao', email: 'asha@acme.in', admin: false })
  expect(await asha.call('listProfiles')).toEqual([])
  company.who = { sub: '3', email: 'eve@acme.in.example.com' }
  expect(await new Visitor().signIn()).toBe('/#sign-in=unknown')

  const { token } = await admin.call<{ token: string }>('invitePerson', 'Ravi', 'ravi@acme.in', false)
  expect((await new Visitor().post('/api/accept', { token, password: 'a long password' })).error!.message).toContain('takes no passwords')
  expect((await new Visitor().post('/api/sign-in', { email: 'ravi@acme.in', password: 'a long password' })).error!.message).toContain('takes no passwords')
  // The one who started the server can always come back.
  expect(await new Visitor().post('/api/sign-in', { email: 'admin@localhost', password: 'a long password' })).toMatchObject({ ok: true })
})

it('believes only an answer that the company signed for this server and this visit', async () => {
  await start({ domains: ['acme.in'] })
  const wrong: [string, Pretend['spoil']][] = [
    ['the signature', () => { company.keys = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }],
    ['none at all', (_c, h) => { h['alg'] = 'none' }],
    ['a shared secret', (_c, h) => { h['alg'] = 'HS256' }],
    ['another issuer', (c) => { c['iss'] = 'https://example.com' }],
    ['another client', (c) => { c['aud'] = 'other' }],
    ['made for another too', (c) => { c['aud'] = [CLIENT, 'other']; c['azp'] = 'other' }],
    ['an old one', (c) => { c['exp'] = Date.now() / 1000 - 600 }],
    ['another visit', (c) => { c['nonce'] = 'x' }],
    ['nobody', (c) => { delete c['sub'] }],
  ]
  for (const [what, spoil] of wrong) {
    company.keys = null
    company.spoil = spoil
    const v = new Visitor()
    expect(await v.signIn(), what).toBe('/#sign-in=failed')
    expect(await v.me(), what).toBeNull()
  }
  company.keys = null
  for (const verified of [false, undefined]) {
    company.spoil = (c) => { c['email_verified'] = verified }
    expect(await new Visitor().signIn()).toBe('/#sign-in=no-email')
  }
  company.spoil = () => {}
  expect(await new Visitor().signIn()).toBe('/')

  // Someone who is sent the end of another person's visit does not end up in their account.
  const eve = new Visitor()
  const away = (await eve.get(`${at}/auth/start`)).headers.get('location')!
  const end = (await eve.get(away)).headers.get('location')!
  expect((await new Visitor().get(end)).headers.get('location')).toBe('/#sign-in=expired')
  expect((await eve.get(end)).headers.get('location')).toBe('/')
  // Nor does it work twice.
  expect((await eve.get(end)).headers.get('location')).toBe('/#sign-in=expired')
  expect((await eve.get(`${at}/auth/callback?error=access_denied&state=x`)).headers.get('location')).toBe('/#sign-in=expired')
})

it('says what is wrong with the settings', async () => {
  const vault = new Vault(folder)
  const make = (issuer: string, more: Partial<CompanyOptions> = {}) => new Company({ issuer, client: 'a', secret: 'b', ...more }, vault)
  expect(make('google').name).toBe('Google')
  expect(make('https://acme.okta.com').name).toBe('Okta')
  expect(make('https://login.microsoftonline.com/0f0f/v2.0/').name).toBe('Microsoft')
  expect(() => make('https://login.microsoftonline.com/common/v2.0')).toThrow('every company')
  expect(() => make('http://acme.in')).toThrow('https')
  expect(() => make('google', { secret: '' })).toThrow('STORELIGHT_SIGN_IN_SECRET')
  await start({ issuer: 'http://127.0.0.1:9' })
  expect(told).toContain('Acme cannot be used now')
  expect(await new Visitor().signIn()).toBe('/#sign-in=failed')
})
