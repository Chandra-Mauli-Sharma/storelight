/** The sign-in to services of Google, with the key file of a service account or with the gcloud tool. */
import { createSign } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import type { OpenOptions } from './driver'
import { DbError } from './errors'
import { openDoor, send, type Door } from './http'

const run = promisify(execFile)
const parse = <T>(text: string): T | null => { try { return JSON.parse(text) as T } catch { return null } }

/** What stands in the key file of a service account, and in what the gcloud tool keeps of a sign-in. */
export interface KeyFile {
  type?: string; project_id?: string; quota_project_id?: string; private_key_id?: string; private_key?: string; client_email?: string; token_uri?: string
  client_id?: string; client_secret?: string; refresh_token?: string
}
interface Token { value: string; until: number }

const cloudFolder = (): string => process.env['CLOUDSDK_CONFIG'] || (process.platform === 'win32' ? join(process.env['APPDATA'] ?? homedir(), 'gcloud') : join(homedir(), '.config', 'gcloud'))
const NO_SIGN_IN = 'Choose the key file of a service account, or sign in on this computer with: gcloud auth application-default login'

export async function readKey(path: string | undefined): Promise<KeyFile> {
  const at = path ? path.replace(/^~(?=[\\/])/, homedir()) : process.env['GOOGLE_APPLICATION_CREDENTIALS'] || join(cloudFolder(), 'application_default_credentials.json')
  const text = await readFile(at, 'utf8').catch(() => null)
  if (text === null) throw new DbError(path ? `The key file could not be read: ${path}` : `There is no Google sign-in on this computer. ${NO_SIGN_IN}`, { code: 'NO_SIGN_IN' })
  const key = parse<KeyFile>(text)
  if (!key || typeof key !== 'object' || !key.type) throw new DbError(`This is not a key file of Google Cloud: ${at}`, { code: 'NO_SIGN_IN' })
  if (path && key.type !== 'service_account' && key.type !== 'authorized_user') throw new DbError(`A key file of the kind ${key.type} cannot be used here. ${NO_SIGN_IN}`, { code: 'NO_SIGN_IN' })
  return key
}

const base64 = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
/** What a service account shows in place of a password: who it is, signed with its key, good for an hour. */
export function signedClaim(key: KeyFile, audience: string, scope: string, now = Math.floor(Date.now() / 1000)): string {
  const head = `${base64({ alg: 'RS256', typ: 'JWT', ...(key.private_key_id ? { kid: key.private_key_id } : {}) })}.${base64({ iss: key.client_email, scope, aud: audience, iat: now, exp: now + 3600 })}`
  try {
    return `${head}.${createSign('RSA-SHA256').update(head).sign(key.private_key!, 'base64url')}`
  } catch { throw new DbError('The private key in this key file cannot be read. Download the file again.', { code: 'NO_SIGN_IN' }) }
}

/** A sign-in that only the gcloud tool knows how to use, such as one through a company. */
async function toolToken(): Promise<Token> {
  // An app opened from the Finder does not get the PATH of the terminal.
  const path = [process.env['PATH'] ?? '', ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), 'google-cloud-sdk', 'bin')])].join(delimiter)
  try {
    const { stdout } = await run('gcloud', ['auth', 'application-default', 'print-access-token'], { env: { ...process.env, PATH: path }, timeout: 30_000, windowsHide: true, shell: process.platform === 'win32' })
    return { value: stdout.trim(), until: Date.now() + 300_000 }
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') throw new DbError('This sign-in needs the gcloud command line tool, which was not found on this computer.', { code: 'NO_SIGN_IN' })
    throw new DbError('The gcloud tool gave no access. Run this in a terminal, and connect again: gcloud auth application-default login', { code: 'EXPIRED' })
  }
}

/** Asks for a new token when the last one is about to end. */
export class GoogleSignIn {
  private now: Promise<Token> | null = null
  private signDoor: Door | null = null

  constructor(private readonly options: OpenOptions, private readonly key: KeyFile, private readonly scope: string) {}

  private async fetch(): Promise<Token> {
    const { key } = this
    const service = key.type === 'service_account'
    if (!service && key.type !== 'authorized_user') return toolToken()
    const url = new URL((service && key.token_uri) || 'https://oauth2.googleapis.com/token')
    const plain = url.protocol === 'http:'
    if (plain && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname)) throw new DbError('This key file asks to sign in without encryption, which is not safe.', { code: 'NO_SIGN_IN' })
    const { profile } = this.options
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number(url.port || (plain ? 80 : 443))
    // A certificate that was given for the database is of no use here.
    this.signDoor ??= (await openDoor({ ...this.options, profile: { ...profile, host, port, tls: { mode: plain ? 'disable' : 'verify', caPath: profile.tls.caPath, certPath: '', keyPath: '' } } }, '')).door
    const form: Record<string, string> = service
      ? { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: signedClaim(key, url.href, this.scope) }
      : { grant_type: 'refresh_token', client_id: key.client_id ?? '', client_secret: key.client_secret ?? '', refresh_token: key.refresh_token ?? '' }
    const { status, answer } = await send(this.signDoor, { method: 'POST', host, port, path: url.pathname + url.search, headers: { host: url.host, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }, AbortSignal.timeout(30_000))
    const got = parse<{ access_token?: string; expires_in?: number; error?: string; error_description?: string }>(answer)
    if (status === 200 && got?.access_token) return { value: got.access_token, until: Date.now() + (got.expires_in ?? 3600) * 1000 }
    const said = got?.error_description ?? got?.error ?? `The answer was ${status}.`
    if (got?.error === 'invalid_grant' && !service) throw new DbError('The Google sign-in on this computer has ended. Run this in a terminal, and connect again: gcloud auth application-default login', { code: 'EXPIRED', detail: said })
    if (/iat|exp|time ?frame/i.test(said)) throw new DbError('The clock of this computer is wrong, so Google refused the sign-in.', { code: 'CLOCK', detail: said })
    throw new DbError('Google did not accept this key file. The key may have been deleted.', { code: 'AUTHENTICATION_FAILED', detail: said })
  }

  async token(): Promise<string> {
    const now = await (this.now ??= this.renew())
    if (now.until > Date.now() + 60_000) return now.value
    return (await (this.now = this.renew())).value
  }
  /** The server did not take the last one. */
  forget(): void { this.now = null }
  close(): void { this.signDoor?.destroy() }
  private renew(): Promise<Token> {
    const token = this.fetch()
    token.catch(() => { this.now = null })
    return token
  }
}
