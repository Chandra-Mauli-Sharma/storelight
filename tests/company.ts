import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export const CLIENT = 'storelight'
export const SECRET = 'a secret: with+signs/&%'
/** Stands in for the accounts of a company. Whoever comes is signed in at once as `who`. */
export interface Pretend { issuer: string; who: Record<string, unknown>; spoil: (claims: Record<string, unknown>, head: Record<string, unknown>) => void; keys: KeyObject | null; asked: string[]; close: () => Promise<void>; }
export async function pretendCompany(): Promise<Pretend> {
  const codes = new Map<string, { nonce: string; challenge: string; back: string; claims: Record<string, unknown> }>()
  const pair = { kid: randomUUID(), ...generateKeyPairSync('rsa', { modulusLength: 2048 }) }
  const http: Server = createServer((req, res) => {
    const url = new URL(req.url!, it.issuer)
    it.asked.push(url.pathname)
    const say = (status: number, value: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (url.pathname === '/.well-known/openid-configuration') return say(200, { issuer: it.issuer, authorization_endpoint: `${it.issuer}/authorize`, token_endpoint: `${it.issuer}/token`, jwks_uri: `${it.issuer}/keys` })
    if (url.pathname === '/keys') return say(200, { keys: [{ ...pair.publicKey.export({ format: 'jwk' }), kid: pair.kid, use: 'sig', alg: 'RS256' }] })
    if (url.pathname === '/authorize') {
      const p = url.searchParams
      const code = randomUUID()
      codes.set(code, { nonce: p.get('nonce')!, challenge: p.get('code_challenge')!, back: p.get('redirect_uri')!, claims: { ...it.who } })
      return void res.writeHead(302, { location: `${p.get('redirect_uri')}?code=${code}&state=${p.get('state')}` }).end()
    }
    let body = ''
    req.on('data', (d) => { body += String(d) }).on('end', () => {
      const p = new URLSearchParams(body)
      const found = codes.get(p.get('code') ?? '')
      codes.delete(p.get('code') ?? '')
      const [id, secret] = Buffer.from((req.headers.authorization ?? '').slice(6), 'base64').toString().split(':').map((x) => decodeURIComponent(x.replace(/\+/g, ' ')))
      if (id !== CLIENT || secret !== SECRET) return say(401, { error: 'invalid_client' })
      if (!found || found.back !== p.get('redirect_uri') || createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url') !== found.challenge) return say(400, { error: 'invalid_grant' })
      const now = Math.floor(Date.now() / 1000)
      const head: Record<string, unknown> = { alg: 'RS256', kid: pair.kid }
      const claims: Record<string, unknown> = { iss: it.issuer, aud: CLIENT, iat: now, exp: now + 300, nonce: found.nonce, email_verified: true, ...found.claims }
      it.spoil(claims, head)
      const text = [head, claims].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
      say(200, { access_token: 'x', token_type: 'Bearer', id_token: `${text}.${head['alg'] === 'none' ? '' : sign('sha256', Buffer.from(text), it.keys ?? pair.privateKey).toString('base64url')}` })
    })
  })
  const it: Pretend = { issuer: '', who: {}, spoil: () => {}, keys: null, asked: [], close: () => new Promise((r) => { http.close(() => r()); http.closeAllConnections() }) }
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  it.issuer = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  return it
}
