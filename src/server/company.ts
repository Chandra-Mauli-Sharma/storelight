import { constants, createHash, createPublicKey, randomBytes, timingSafeEqual, verify, type JsonWebKeyInput, type KeyObject } from 'node:crypto'
import { DbError } from '../core/errors'
import { log } from '../main/log'
import type { Vault } from './vault'

/** The accounts of a company, such as those of Google, Microsoft or Okta (OpenID Connect). */
export interface CompanyOptions {
  issuer: string
  client: string
  secret: string
  /** What the button says. */
  name?: string
  /** People with an address in one of these join by themselves, without a right to anything. */
  domains?: string[]
  /** Nobody uses a password, except the first administrator. */
  only?: boolean
}
/** Who the company says this is. `subject` stays the same when the address changes. */
export interface Identity { subject: string; email: string; name: string; joins: boolean }

/** What the page can say about a sign-in that did not work. Never text from outside, which someone could put in a link. */
export type CompanyProblem = 'failed' | 'unknown' | 'off' | 'taken' | 'no-email' | 'expired'
export class CompanyError extends DbError {
  constructor(readonly problem: CompanyProblem, message: string) { super(message, { code: 'COMPANY_SIGN_IN' }) }
}

interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; token_endpoint_auth_methods_supported?: string[] }
interface Claims { iss?: unknown; aud?: unknown; azp?: unknown; exp?: unknown; iat?: unknown; nbf?: unknown; nonce?: unknown; sub?: unknown; email?: unknown; email_verified?: unknown; preferred_username?: unknown; name?: unknown; hd?: unknown }
interface Started { state: string; nonce: string; verifier: string; until: number }
type Key = JsonWebKeyInput['key'] & { kid?: string; use?: string; alg?: string }

const GOOGLE = 'https://accounts.google.com'
const MICROSOFT = 'login.microsoftonline.com'
const HOUR = 3_600_000
const SOON = 10 * 60_000
/** How far the clocks of two servers may be apart, in seconds. */
const APART = 120
const PSS = { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
const ALGORITHMS: Record<string, { hash: string | null; type: string; curve?: string; more?: object }> = {
  RS256: { hash: 'sha256', type: 'rsa' }, RS384: { hash: 'sha384', type: 'rsa' }, RS512: { hash: 'sha512', type: 'rsa' },
  PS256: { hash: 'sha256', type: 'rsa', more: PSS }, PS384: { hash: 'sha384', type: 'rsa', more: PSS }, PS512: { hash: 'sha512', type: 'rsa', more: PSS },
  ES256: { hash: 'sha256', type: 'ec', curve: 'prime256v1', more: { dsaEncoding: 'ieee-p1363' } }, ES384: { hash: 'sha384', type: 'ec', curve: 'secp384r1', more: { dsaEncoding: 'ieee-p1363' } }, ES512: { hash: 'sha512', type: 'ec', curve: 'secp521r1', more: { dsaEncoding: 'ieee-p1363' } },
  EdDSA: { hash: null, type: 'ed25519' },
}

const here = (url: URL): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
/** A secret must not travel unprotected, except to the same computer. */
function safe(address: string): string {
  const url = new URL(address)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && here(url))) throw new Error(`${address} has to start with https.`)
  return address
}
const same = (a: string, b: string): boolean => { const [x, y] = [Buffer.from(a), Buffer.from(b)]; return x.length === y.length && timingSafeEqual(x, y) }
const json = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))

export class Company {
  readonly name: string
  readonly only: boolean
  private readonly issuer: string
  private readonly domains: string[]
  private found: { at: number; value: Discovery } | null = null
  private keys: { at: number; value: Key[] } | null = null

  constructor(private readonly options: CompanyOptions, private readonly vault: Vault) {
    if (!options.client || !options.secret) throw new Error('Signing in with the accounts of a company also needs STORELIGHT_SIGN_IN_CLIENT and STORELIGHT_SIGN_IN_SECRET.')
    this.issuer = safe((options.issuer.trim().toLowerCase() === 'google' ? GOOGLE : options.issuer.trim()).replace(/\/$/, ''))
    const url = new URL(this.issuer)
    if (url.hostname === MICROSOFT && /^\/(?:common|organizations|consumers)\b/i.test(url.pathname)) throw new Error(`${this.issuer} lets in the accounts of every company. Put the id of your own directory there: https://${MICROSOFT}/<directory id>/v2.0`)
    this.name = options.name?.trim().slice(0, 40) || (this.issuer === GOOGLE ? 'Google' : url.hostname === MICROSOFT ? 'Microsoft' : /(?:^|\.)okta(?:preview)?\.com$/.test(url.hostname) ? 'Okta' : url.hostname)
    this.only = options.only === true
    this.domains = (options.domains ?? []).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)
  }

  private async ask<T>(address: string, init: RequestInit = {}): Promise<T> {
    const answer = await fetch(safe(address), { ...init, redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { accept: 'application/json', ...init.headers } })
    const text = (await answer.text()).slice(0, 1_000_000)
    let body: unknown
    try { body = JSON.parse(text) } catch { throw new Error(`${new URL(address).host} answered ${answer.status} without JSON.`) }
    if (!answer.ok) {
      const { error, error_description: more } = body as { error?: unknown; error_description?: unknown }
      throw new Error(`${new URL(address).host} answered ${answer.status}: ${[error, more].filter((x) => typeof x === 'string').join(', ').slice(0, 300)}`)
    }
    return body as T
  }
  /** Where the company signs people in. Looked up again every hour. */
  private async about(): Promise<Discovery> {
    if (this.found && this.found.at > Date.now() - HOUR) return this.found.value
    const value = await this.ask<Discovery>(`${this.issuer}/.well-known/openid-configuration`)
    // Microsoft answers with the id of the directory when it is asked by its name.
    const microsoft = new URL(this.issuer).hostname === MICROSOFT && String(value.issuer).startsWith(`https://${MICROSOFT}/`) && !String(value.issuer).includes('{')
    if (String(value.issuer).replace(/\/$/, '') !== this.issuer && !microsoft) throw new Error(`${this.issuer} says that it is ${String(value.issuer)}. Use that address.`)
    for (const at of [value.authorization_endpoint, value.token_endpoint, value.jwks_uri]) safe(at)
    this.found = { at: Date.now(), value }
    return value
  }
  /** Looks everything up once, so that a wrong setting shows at the start. */
  async check(): Promise<void> { await this.about() }

  private async key(kid: string | undefined, algorithm: string): Promise<KeyObject> {
    const wanted = ALGORITHMS[algorithm]!
    const fits = (k: Key): boolean => (kid === undefined || k.kid === kid) && (k.use === undefined || k.use === 'sig') && (k.alg === undefined || k.alg === algorithm)
    let list = this.keys?.value ?? []
    // Keys change from time to time. An unknown one is looked up again, but not more than once a minute.
    if (!this.keys || this.keys.at < Date.now() - 24 * HOUR || (!list.some(fits) && this.keys.at < Date.now() - 60_000)) {
      list = (await this.ask<{ keys: Key[] }>((await this.about()).jwks_uri)).keys
      this.keys = { at: Date.now(), value: list }
    }
    for (const jwk of list.filter(fits)) {
      const key = createPublicKey({ key: jwk, format: 'jwk' })
      if (key.asymmetricKeyType === wanted.type && (!wanted.curve || key.asymmetricKeyDetails?.namedCurve === wanted.curve)) return key
    }
    throw new Error('The answer was signed with a key that is not known.')
  }

  /** Where the person goes to sign in, and what their browser keeps meanwhile. */
  async start(back: string): Promise<{ to: string; kept: string }> {
    const about = await this.about().catch((e: unknown) => { throw this.failed(e) })
    const [state, nonce, verifier] = [0, 1, 2].map(() => randomBytes(32).toString('base64url')) as [string, string, string]
    const to = new URL(about.authorization_endpoint)
    const say = { response_type: 'code', client_id: this.options.client, redirect_uri: back, scope: 'openid email profile', state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }
    for (const [name, value] of Object.entries(say)) to.searchParams.set(name, value)
    return { to: to.href, kept: Buffer.from(this.vault.close(JSON.stringify({ state, nonce, verifier, until: Date.now() + SOON } satisfies Started)), 'base64').toString('base64url') }
  }
  private failed(error: unknown): CompanyError {
    if (error instanceof CompanyError) return error
    const message = error instanceof Error ? `${error.message}${error.cause instanceof Error ? ` (${error.cause.message})` : ''}` : String(error)
    log('warn', `sign-in with ${this.name}: ${message}`)
    return new CompanyError('failed', message)
  }

  /** What the person came back with. Ends with who they are. */
  async finish(back: string, query: URLSearchParams, kept: string): Promise<Identity> {
    try {
      let started: Started
      try { started = JSON.parse(this.vault.open(Buffer.from(kept, 'base64url').toString('base64'))) as Started } catch { throw new CompanyError('expired', 'This browser did not start here.') }
      if (started.until < Date.now() || !same(query.get('state') ?? '', started.state)) throw new CompanyError('expired', 'This took too long, or was started elsewhere.')
      const code = query.get('code')
      if (!code) throw new Error(`No code: ${String(query.get('error') ?? '').slice(0, 100)} ${String(query.get('error_description') ?? '').slice(0, 300)}`)
      const about = await this.about()
      const { client, secret } = this.options
      const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: back, code_verifier: started.verifier })
      const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
      const ways = about.token_endpoint_auth_methods_supported
      if (ways && !ways.includes('client_secret_basic') && ways.includes('client_secret_post')) { body.set('client_id', client); body.set('client_secret', secret) }
      else headers['authorization'] = `Basic ${Buffer.from(`${form(client)}:${form(secret)}`).toString('base64')}`
      const { id_token: token } = await this.ask<{ id_token?: unknown }>(about.token_endpoint, { method: 'POST', headers, body })
      if (typeof token !== 'string') throw new Error('The answer does not say who this is.')
      return this.identity(await this.claims(token, started.nonce, about.issuer))
    } catch (error) { throw this.failed(error) }
  }

  private async claims(token: string, nonce: string, issuer: string): Promise<Claims> {
    const [head = '', body = '', signature = '', ...rest] = token.split('.')
    if (rest.length || !signature) throw new Error('The answer was not understood.')
    const { alg, kid } = json(head) as { alg?: unknown; kid?: unknown }
    const way = typeof alg === 'string' && Object.hasOwn(ALGORITHMS, alg) ? ALGORITHMS[alg]! : null
    if (!way) throw new Error(`The answer is signed with ${String(alg).slice(0, 20)}, which is not taken.`)
    const key = await this.key(typeof kid === 'string' ? kid : undefined, alg as string)
    if (!verify(way.hash, Buffer.from(`${head}.${body}`), { key, ...way.more }, Buffer.from(signature, 'base64url'))) throw new Error('The signature of the answer is wrong.')
    const claims = json(body) as Claims
    const now = Date.now() / 1000
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (claims.iss !== issuer) throw new Error('The answer comes from someone else.')
    if (!audience.includes(this.options.client) || (audience.length > 1 && claims.azp === undefined) || (claims.azp !== undefined && claims.azp !== this.options.client)) throw new Error('The answer is meant for someone else.')
    if (typeof claims.exp !== 'number' || claims.exp < now - APART) throw new Error('The answer is too old. Is the clock of this server right?')
    if ((typeof claims.iat === 'number' && claims.iat > now + APART) || (typeof claims.nbf === 'number' && claims.nbf > now + APART)) throw new Error('The answer is from the future. Is the clock of this server right?')
    if (typeof claims.nonce !== 'string' || !same(claims.nonce, nonce)) throw new Error('The answer belongs to another sign-in.')
    if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('The answer does not say who this is.')
    return claims
  }

  private identity(claims: Claims): Identity {
    const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    const microsoft = new URL(this.issuer).hostname === MICROSOFT
    // Microsoft does not say whether an address was checked, but only the administrators of a directory set them.
    const email = (text(claims.email) || (microsoft ? text(claims.preferred_username) : '')).toLowerCase()
    if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 200) throw new CompanyError('no-email', 'The account has no email address.')
    if (claims.email_verified !== true && claims.email_verified !== 'true' && !(microsoft && claims.email_verified === undefined)) throw new CompanyError('no-email', 'The email address of the account was never checked.')
    const domain = email.split('@').at(-1)!
    // An account that someone made at Google with an address of the company is not one that the company manages.
    const managed = this.issuer !== GOOGLE || text(claims.hd).toLowerCase() === domain
    return { subject: `${String(claims.iss)} ${String(claims.sub)}`, email, name: text(claims.name).slice(0, 100) || email.split('@')[0]!, joins: managed && this.domains.includes(domain) }
  }
}
/** As a form writes it, which the two halves of a Basic header have to be. */
const form = (text: string): string => new URLSearchParams([['', text]]).toString().slice(1)
