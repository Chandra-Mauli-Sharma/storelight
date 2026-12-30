import { createReadStream, existsSync, readFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { DbError, toErrorInfo } from '../core/errors'
import { startLog } from '../main/log'
import type { TeamPerson } from '../shared/team'
import { Actions } from './actions'
import { Server, type CallName } from './calls'
import { Company, CompanyError, type CompanyOptions } from './company'
import { Forms } from './forms'
import { log } from '../main/log'
import { FIRST, People, type From } from './people'
import { Team } from './team'
import { Tools } from './tools'
import { Vault } from './vault'

export interface ServerOptions {
  folder: string
  host: string
  port: number
  /** The address that people type, when something stands before this server. */
  url: string
  key: string
  /** The built page. */
  pages: string
  version: string
  /** The email address of someone who gets a new link at the start, such as an administrator without a password. */
  reset?: string
  /** The accounts of a company to sign in with. */
  company?: CompanyOptions | null
  /** Where the link for the first administrator is shown. */
  tell: (text: string) => void
}

const BODY = 8 * 1024 * 1024
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon' }
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin',
}

/** The page where plugins run. It says itself what it may do, and here only that nobody else can show it, and that it never shares the origin of the server. */
const PLUGIN_PAGE = { ...HEADERS, 'content-security-policy': "sandbox allow-scripts; frame-ancestors 'self'", 'x-frame-options': 'SAMEORIGIN' }

const BROWSERS: [RegExp, string][] = [[/\bEdgA?\//, 'Edge'], [/\bOPR\//, 'Opera'], [/\b(?:Firefox|FxiOS)\//, 'Firefox'], [/(?:Chrome|CriOS)\//, 'Chrome'], [/\bSafari\//, 'Safari']]
const SYSTEMS: [RegExp, string][] = [[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS X/, 'macOS'], [/CrOS/, 'ChromeOS'], [/Linux/, 'Linux']]
/** Enough to know one's own browser in a list, and no more. */
export function browserOf(agent: string): string {
  const [browser, system] = [BROWSERS, SYSTEMS].map((all) => all.find(([mark]) => mark.test(agent))?.[1])
  return browser && system ? `${browser} on ${system}` : browser ?? system ?? ''
}

/** Starts the server of a team. Ends with a way to stop it, and the port that it listens on. */
export async function startServer(options: ServerOptions): Promise<{ port: number; stop: () => Promise<void>; http: HttpServer }> {
  const { folder } = options
  const vault = new Vault(folder, options.key)
  startLog(folder)
  const company = options.company ? new Company(options.company, vault) : null
  const people = new People(folder, company?.only)
  const team = new Team(folder, vault, people)
  const forms = new Forms(folder, team)
  const tools = new Tools(folder, team, forms, options.version)
  const actions = new Actions(folder)
  const server = new Server(folder, team, forms, tools, actions, options.version, company)
  tools.shelves = server
  await rm(join(folder, 'files'), { recursive: true, force: true })
  const listening = new Set<{ token: string; response: ServerResponse }>()
  team.changed = () => { for (const { response } of listening) response.write('data: changed\n\n') }
  // An open page hears that something has changed, asks for it, and learns that it has to sign in again.
  people.ended = () => { for (const { token, response } of listening) if (!people.signedIn(token)) response.end('data: changed\n\n') }
  people.joined = (person) => void actions.note(person, { kind: 'joined', about: person.name, more: person.email })
  const beat = setInterval(() => { for (const { response } of listening) response.write(': here\n\n') }, 25_000)
  beat.unref()
  const secure = /^https:/i.test(options.url)
  const cookie = secure ? '__Host-storelight' : 'storelight'
  const setCookie = (token: string): string => `${cookie}=${token}; Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}${token ? '' : '; Max-Age=0'}`
  /** Kept while someone is away at their company. It has to come along when they are sent back from there, so it is not strict. */
  const away = secure ? '__Host-storelight-away' : 'storelight-away'
  const setAway = (kept: string): string => `${away}=${kept}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${kept ? 600 : 0}`
  const cookieOf = (request: IncomingMessage, name: string): string => (request.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? ''
  const go = (response: ServerResponse, to: string, cookies: string[]): void => void response.writeHead(302, { ...HEADERS, 'cache-control': 'no-store', location: to, 'set-cookie': cookies }).end()
  const tokenOf = (request: IncomingMessage): string => cookieOf(request, cookie)

  const say = (response: ServerResponse, status: number, value: unknown, more: Record<string, string> = {}): void => {
    response.writeHead(status, { ...HEADERS, 'content-type': 'application/json', 'cache-control': 'no-store', ...more })
    response.end(JSON.stringify(value))
  }
  const read = async (request: IncomingMessage): Promise<Record<string, unknown>> => {
    const parts: Buffer[] = []
    let size = 0
    for await (const part of request as AsyncIterable<Buffer>) {
      size += part.length
      if (size > BODY) throw new DbError('This is too large to send.', { code: 'TOO_LARGE' })
      parts.push(part)
    }
    const body: unknown = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new DbError('This was not understood.')
    return body as Record<string, unknown>
  }
  /** Another site that someone has open must not be able to ask anything in their name. */
  const fromHere = (request: IncomingMessage): boolean => {
    if (!/^application\/json\b/i.test(request.headers['content-type'] ?? '')) return false
    const { origin } = request.headers
    if (!origin) return true
    try { return origin === (options.url ? new URL(options.url).origin : new URL(`http://${request.headers.host}`).origin) } catch { return false }
  }

  /** Behind another server, everyone would seem to come from there. What it adds is the last in the list. */
  const sender = (request: IncomingMessage): string => (options.url && String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim().slice(0, 60)) || (request.socket.remoteAddress ?? '')

  const from = (request: IncomingMessage): From => ({ address: sender(request), browser: browserOf(request.headers['user-agent'] ?? '') })

  const page = async (response: ServerResponse, path: string): Promise<void> => {
    const root = resolve(options.pages)
    const wanted = resolve(root, `.${normalize(`/${path === '/' ? 'index.html' : path}`)}`)
    if (!wanted.startsWith(root + sep)) return say(response, 404, {})
    try {
      const body = await readFile(wanted)
      response.writeHead(200, { ...(wanted === join(root, 'plugin.html') ? PLUGIN_PAGE : HEADERS), 'content-type': TYPES[extname(wanted)] ?? 'application/octet-stream', 'cache-control': /-[\w-]{8}\.\w+$/.test(wanted) ? 'public, max-age=31536000, immutable' : 'no-cache' })
      response.end(body)
    } catch { say(response, 404, {}) }
  }

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://server')
    if (pathname === '/health') return say(response, 200, { ok: true })
    if (pathname === '/mcp') return tools.answer(request, response, sender(request), HEADERS)
    if (pathname === '/v1/forms' || pathname.startsWith('/v1/forms/')) return tools.api(request, response, sender(request), HEADERS)
    if (company && request.method === 'GET' && (pathname === '/auth/start' || pathname === '/auth/callback')) {
      const back = `${url}/auth/callback`
      try {
        if (pathname === '/auth/start') { const { to, kept } = await company.start(back); return go(response, to, [setAway(kept)]) }
        const token = await people.known(await company.finish(back, searchParams, cookieOf(request, away)), from(request))
        return go(response, '/', [setAway(''), setCookie(token)])
      } catch (error) {
        if (!(error instanceof CompanyError)) log('error', `sign-in: ${error instanceof Error ? error.message : String(error)}`)
        return go(response, `/#sign-in=${error instanceof CompanyError ? error.problem : 'failed'}`, [setAway('')])
      }
    }
    if (!pathname.startsWith('/api/')) return request.method === 'GET' || request.method === 'HEAD' ? page(response, decodeURIComponent(pathname)) : say(response, 405, {})
    const token = tokenOf(request)
    let person: TeamPerson | null = token ? people.visitor(token) : null

    if (request.method === 'GET') {
      if (pathname === '/api/me') return say(response, 200, { me: person, company: company && { name: company.name, only: company.only } })
      if (!person) return say(response, 401, {})
      if (pathname === '/api/events') {
        response.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
        response.write(': here\n\n')
        const one = { token, response }
        listening.add(one)
        response.on('close', () => listening.delete(one))
        return
      }
      const file = /^\/api\/file\/([\w-]{20,100})$/.exec(pathname)?.[1]
      const found = file && server.file(person, file)
      if (!found) return say(response, 404, {})
      response.writeHead(200, { ...HEADERS, 'content-type': 'application/octet-stream', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="storelight${extname(found.name).replace(/[^.\w]/g, '')}"; filename*=UTF-8''${encodeURIComponent(found.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}` })
      const stream = createReadStream(found.path)
      stream.on('error', () => response.destroy())
      response.on('close', () => { stream.destroy(); void rm(found.path, { force: true }) })
      stream.pipe(response)
      return
    }
    if (request.method !== 'POST') return say(response, 405, {})
    if (!fromHere(request)) return say(response, 403, { ok: false, error: { message: 'This did not come from the page of this server. If something stands before it, start it with STORELIGHT_URL set to the address that people type.' } })
    try {
      const body = await read(request)
      // Someone who sends slowly may have been signed out in the meantime.
      person = token ? people.visitor(token) : null
      const text = (name: string): string => { const v = body[name]; if (typeof v !== 'string') throw new DbError('This was not understood.'); return v }
      if (pathname === '/api/sign-in') return say(response, 200, { ok: true }, { 'set-cookie': setCookie(await people.signIn(text('email'), text('password'), from(request))) })
      if (pathname === '/api/invited') { const who = people.invited(text('token')); return say(response, 200, { ok: true, value: who && { name: who.name, email: who.email } }) }
      if (pathname === '/api/accept') {
        const who = people.invited(text('token'))
        const made = await people.accept(text('token'), text('password'), from(request))
        await actions.note(who, { kind: 'password', about: who!.name })
        return say(response, 200, { ok: true }, { 'set-cookie': setCookie(made) })
      }
      if (pathname === '/api/sign-out') { if (token) await people.signOut(token); return say(response, 200, { ok: true }, { 'set-cookie': setCookie('') }) }
      if (!person) return say(response, 401, { ok: false, error: { message: 'Sign in again.', code: 'NOT_SIGNED_IN' } })
      if (pathname !== '/api/request') return say(response, 404, {})
      const calls = server.calls(person, text('page').replace(/[^\w-]/g, '').slice(0, 60), token)
      const name = text('name') as CallName
      const call = Object.hasOwn(calls, name) ? (calls[name] as (...args: unknown[]) => unknown) : undefined
      if (!call) throw new DbError('This needs the app. The server of a team does not offer it.', { code: 'NOT_OFFERED' })
      if (!Array.isArray(body['args'])) throw new DbError('This was not understood.')
      say(response, 200, { ok: true, value: (await call(...(body['args'] as unknown[]))) ?? null })
    } catch (error) {
      say(response, 200, { ok: false, error: toErrorInfo(error instanceof SyntaxError ? new DbError('This was not understood.') : error) })
    }
  }

  let url = options.url.replace(/\/$/, '')
  const http = createServer((request, response) => { void answer(request, response).catch(() => { if (response.headersSent) response.destroy(); else say(response, 500, {}) }) })
  // An answer can take as long as the query does, but a request has to arrive soon.
  http.requestTimeout = 60_000
  await new Promise<void>((done, failed) => { http.once('error', failed); http.listen(options.port, options.host, done) })
  const at = http.address()
  const port = typeof at === 'object' && at ? at.port : options.port

  url = (options.url || `http://${['0.0.0.0', '::'].includes(options.host) ? 'localhost' : options.host}:${port}`).replace(/\/$/, '')
  options.tell(`Storelight for teams ${options.version} is ready at ${url}`)
  if (!people.all().some((p) => p.admin && p.state === 'active')) {
    const waiting = people.all().find((p) => p.admin && p.state === 'invited')
    const first = waiting ? await people.renew(waiting.id) : (await people.invite('Administrator', FIRST, true)).token
    options.tell(`Open this link to choose the first password. It works once, within 7 days:\n${url}/#invite=${first}\nAfter that, sign in as ${waiting?.email ?? FIRST}.`)
  } else if (options.reset) {
    const who = people.all().find((p) => p.email === options.reset!.trim().toLowerCase())
    if (who) await actions.note(null, { kind: 'link', about: who.name })
    options.tell(who ? `Open this link to choose a new password for ${who.email}. It works once, within 7 days:\n${url}/#invite=${await people.renew(who.id)}` : `Nobody here has the email address ${options.reset}.`)
  }
  if (company) {
    options.tell(`People can sign in with ${company.name}. Give it this address to send them back to: ${url}/auth/callback`)
    await company.check().catch((e: unknown) => options.tell(`${company.name} cannot be used now: ${e instanceof Error ? e.message : String(e)}`))
  }
  return {
    port, http,
    stop: async () => {
      clearInterval(beat)
      for (const { response } of listening) response.end()
      http.close()
      http.closeAllConnections()
      await server.close()
    },
  }
}

/** Run by itself, it takes its settings from the environment. */
export async function main(): Promise<void> {
  const { env } = process
  const here = import.meta.dirname
  const pages = join(here, '../team')
  if (!existsSync(join(pages, 'index.html'))) throw new Error(`The page is missing in ${pages}. Build it with: npm run build:server`)
  const running = await startServer({
    folder: env['STORELIGHT_DATA'] || join(process.cwd(), 'storelight-data'), host: env['STORELIGHT_HOST'] || '127.0.0.1', port: Number(env['STORELIGHT_PORT'] || 8420),
    url: env['STORELIGHT_URL'] ?? '', key: env['STORELIGHT_KEY'] ?? '', reset: env['STORELIGHT_RESET'] ?? '',
    company: env['STORELIGHT_SIGN_IN'] ? {
      issuer: env['STORELIGHT_SIGN_IN'], client: env['STORELIGHT_SIGN_IN_CLIENT'] ?? '', secret: env['STORELIGHT_SIGN_IN_SECRET'] ?? '', name: env['STORELIGHT_SIGN_IN_NAME'] ?? '',
      domains: (env['STORELIGHT_SIGN_IN_DOMAINS'] ?? '').split(','), only: /^(?:1|true|yes)$/i.test(env['STORELIGHT_SIGN_IN_ONLY'] ?? ''),
    } : null,
    pages, version: (JSON.parse(readFileSync(join(here, '../../package.json'), 'utf8')) as { version: string }).version,
    tell: (text) => process.stdout.write(`${text}\n`),
  })
  const stop = (): void => { void running.stop().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref() }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}
