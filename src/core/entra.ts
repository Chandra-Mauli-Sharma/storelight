import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { mssqlOptions } from '../shared/mssql'
import type { ConnectionProfile, Secrets } from '../shared/types'
import { DbError } from './errors'

/** Microsoft Entra gives a token in place of a password. It is good for about an hour, and kept only while the app is open. */
interface Token { token: string; expiresOnTimestamp: number }
interface Credential { getToken(scope: string, options?: { abortSignal?: AbortSignal }): Promise<Token | null> }

/** Where a server of each cloud signs in, and what it is asked for. */
export function cloudOf(host: string): { resource: string; authority: string } {
  if (/\.database\.chinacloudapi\.cn$/i.test(host)) return { resource: 'https://database.chinacloudapi.cn/', authority: 'https://login.chinacloudapi.cn' }
  if (/\.database\.usgovcloudapi\.net$/i.test(host)) return { resource: 'https://database.usgovcloudapi.net/', authority: 'https://login.microsoftonline.us' }
  if (/\.documents\.azure\.cn$/i.test(host)) return { resource: 'https://cosmos.azure.com/', authority: 'https://login.chinacloudapi.cn' }
  if (/\.documents\.azure\.us$/i.test(host)) return { resource: 'https://cosmos.azure.com/', authority: 'https://login.microsoftonline.us' }
  if (/\.documents\.azure\.com$/i.test(host)) return { resource: 'https://cosmos.azure.com/', authority: 'https://login.microsoftonline.com' }
  return { resource: 'https://database.windows.net/', authority: 'https://login.microsoftonline.com' }
}

/** How long someone has to sign in, after which the window was most likely closed. */
const PATIENCE_MS = 180_000
const run = promisify(execFile)

async function fromCli(resource: string, tenant: string | undefined): Promise<Token> {
  // An app opened from the Finder does not get the PATH of the terminal.
  const path = [process.env['PATH'] ?? '', ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')])].join(delimiter)
  const words = ['account', 'get-access-token', '--resource', resource, '--output', 'json', ...(tenant ? ['--tenant', tenant] : [])]
  // On Windows it is a script, which only a shell can start. None of the words has anything that a shell would read.
  const windows = process.platform === 'win32'
  try {
    const { stdout } = await run(windows ? 'az.cmd' : 'az', words, { env: { ...process.env, PATH: path }, timeout: 60_000, windowsHide: true, shell: windows })
    const got = JSON.parse(stdout) as { accessToken: string; expires_on?: number; expiresOn: string }
    return { token: got.accessToken, expiresOnTimestamp: got.expires_on ? got.expires_on * 1000 : Date.parse(got.expiresOn.replace(' ', 'T')) }
  } catch (error) {
    const said = ((error as { stderr?: string }).stderr ?? '').trim()
    if ((error as { code?: string }).code === 'ENOENT' || /is not recognized/i.test(said)) throw new DbError('The Azure command line tool was not found on this computer. Install it, or sign in with the browser.', { code: 'NO_AZURE_TOOL' })
    if (/az login|AADSTS|expired/i.test(said)) throw new DbError(`The Azure command line tool is not signed in. Run this in a terminal, and connect again: az login${tenant ? ` --tenant ${tenant}` : ''}`, { code: 'EXPIRED', detail: said })
    throw new DbError('The Azure command line tool gave no access.', { code: 'NO_SIGN_IN', ...(said ? { detail: said } : {}) })
  }
}

/** What Microsoft said, without the numbers and times that it adds at the end. */
export function readEntraError(error: unknown): DbError {
  const said = error instanceof Error ? error.message : String(error)
  const plain = said.replace(/^.*?(AADSTS\d+)/s, '$1').replace(/\s*Trace ID:.*$/s, '').trim()
  const detail = { detail: plain }
  if (/AADSTS7000215|AADSTS7000222/.test(said)) return new DbError('Microsoft Entra did not accept the secret of this application. It may be wrong or have ended.', { code: 'AUTHENTICATION_FAILED', ...detail })
  if (/AADSTS700016/.test(said)) return new DbError('This directory has no application with this ID.', { code: 'AUTHENTICATION_FAILED', ...detail })
  if (/AADSTS9000[23]|AADSTS900023/.test(said)) return new DbError('There is no Microsoft Entra directory with this ID or domain.', { code: 'AUTHENTICATION_FAILED', ...detail })
  if (/user_?cancell?ed|access_denied|AADSTS65004/i.test(said)) return new DbError('The sign-in was cancelled.', { code: 'CANCELLED' })
  return new DbError('Microsoft Entra did not sign you in.', { code: 'AUTHENTICATION_FAILED', ...detail })
}

const credentials = new Map<string, Credential>()
const tokens = new Map<string, Token>()
const asked = new Map<string, Promise<Token>>()

/** Makes what asks for tokens. A test puts its own in place. */
export const makers = {
  browser: async (tenant: string | undefined, user: string, authority: string): Promise<Credential> => {
    const { InteractiveBrowserCredential } = await import('@azure/identity')
    return new InteractiveBrowserCredential({
      authorityHost: authority, ...(tenant ? { tenantId: tenant } : {}), ...(user ? { loginHint: user } : {}),
      browserCustomizationOptions: { successMessage: '<p>You are signed in. You can close this page and go back to Storelight.</p>', errorMessage: '<p>That did not work. Go back to Storelight to see why.</p>' },
    })
  },
  app: async (tenant: string, id: string, secret: string, authority: string): Promise<Credential> => {
    const { ClientSecretCredential } = await import('@azure/identity')
    return new ClientSecretCredential(tenant, id, secret, { authorityHost: authority })
  },
  cli: fromCli,
}

/** The token that signs in to a server. Several connections that need one at the same time ask only once. */
export async function entraToken(profile: ConnectionProfile, secrets: Secrets): Promise<string> {
  const { signin = 'sql', tenant } = mssqlOptions(profile.options ?? '')
  const { resource, authority } = cloudOf(profile.host)
  const secret = signin === 'app' ? secrets.password ?? '' : ''
  if (signin === 'app' && !(tenant && profile.user && secret)) throw new DbError('Enter the directory, the ID of the application and its secret.', { code: 'NO_SIGN_IN' })
  const key = JSON.stringify([signin, authority, resource, tenant ?? '', profile.user.toLowerCase(), secret])
  const kept = tokens.get(key)
  if (kept && kept.expiresOnTimestamp > Date.now() + 5 * 60_000) return kept.token
  const ask = async (): Promise<Token> => {
    if (signin === 'cli') return makers.cli(resource.includes('cosmos') ? resource.replace(/\/$/, '') : resource, tenant)
    const credential = credentials.get(key) ?? (signin === 'app' ? await makers.app(tenant!, profile.user, secret, authority) : await makers.browser(tenant, profile.user, authority))
    credentials.set(key, credential)
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { credentials.delete(key); reject(new DbError('Nobody signed in, so this was given up. Connect again to open the page once more.', { code: 'CANCELLED' })) }, PATIENCE_MS) })
    try {
      const got = await Promise.race([credential.getToken(`${resource}.default`), late])
      if (!got) throw new DbError('Microsoft Entra gave no access.', { code: 'NO_SIGN_IN' })
      return got
    } catch (error) {
      credentials.delete(key)
      throw error instanceof DbError ? error : readEntraError(error)
    } finally { clearTimeout(timer) }
  }
  const asking = asked.get(key) ?? ask().finally(() => asked.delete(key))
  asked.set(key, asking)
  const got = await asking
  tokens.set(key, got)
  return got.token
}
/** Signs out of everything, so that the next connection asks again. */
export function forgetEntra(): void { credentials.clear(); tokens.clear(); asked.clear() }
