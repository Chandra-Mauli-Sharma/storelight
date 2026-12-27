/**
 * How to sign in to SQL Server: `sql` is a user of the server, `windows` a Windows account with its password, `browser`
 * Microsoft Entra in the browser, `cli` the Azure command line tool, and `app` an application with a secret of its own.
 */
export type MssqlSignIn = 'sql' | 'windows' | 'browser' | 'cli' | 'app'
export const MSSQL_SIGN_INS: Record<MssqlSignIn, string> = {
  sql: 'User and password', windows: 'Windows account', browser: 'Microsoft Entra, in the browser', cli: 'Microsoft Entra, with the Azure CLI', app: 'Microsoft Entra application',
}

/** What a connection to SQL Server needs besides its host. */
export interface MssqlOptions {
  signin?: MssqlSignIn
  /** The Microsoft Entra directory, as its ID or one of its domains. */
  tenant?: string
  /** The name of an instance, whose port the server is asked for. */
  instance?: string
}
const CHECKS: Record<keyof MssqlOptions, (value: string) => string | null> = {
  signin: (v) => (v in MSSQL_SIGN_INS ? null : `"${v}" is not a way to sign in to SQL Server. There are ${Object.keys(MSSQL_SIGN_INS).join(', ')}.`),
  tenant: (v) => (/^[a-z\d][a-z\d.-]*$/i.test(v) ? null : `"${v}" is not the ID or the domain of a Microsoft Entra directory.`),
  instance: (v) => (/^[\p{L}_&#][\p{L}\p{N}_$#&]{0,15}$/u.test(v) ? null : `"${v}" is not the name of a SQL Server instance.`),
}

export function mssqlOptions(text: string): MssqlOptions {
  const out: Record<string, string> = {}
  for (const [name, raw] of new URLSearchParams(text)) {
    if (!(name in CHECKS)) throw new Error(`${name} is not a setting of a SQL Server connection. There are ${Object.keys(CHECKS).join(', ')}.`)
    const value = raw.trim()
    if (!value) continue
    const wrong = CHECKS[name as keyof MssqlOptions](value)
    if (wrong) throw new Error(wrong)
    out[name] = value
  }
  return out as MssqlOptions
}
export const writeMssqlOptions = (options: MssqlOptions): string =>
  new URLSearchParams(Object.entries(options).filter((e): e is [string, string] => Boolean(e[1]) && !(e[0] === 'signin' && e[1] === 'sql'))).toString()

export const mssqlSignIn = (options: string | undefined): MssqlSignIn => {
  const found = new URLSearchParams(options ?? '').get('signin') ?? 'sql'
  return found in MSSQL_SIGN_INS ? (found as MssqlSignIn) : 'sql'
}
/** The ways that need nothing secret from Storelight. */
export const signsInElsewhere = (signin: MssqlSignIn): boolean => signin === 'browser' || signin === 'cli'

/** SHOP\asha is an account of the domain SHOP. asha@shop.example and .\asha are taken by the server as they are. */
export function windowsAccount(user: string): { domain: string; userName: string } {
  const [, domain, name] = /^([^\\/]+)[\\/](.+)$/.exec(user.trim()) ?? []
  return domain && name ? { domain: domain === '.' ? '' : domain, userName: name } : { domain: '', userName: user.trim() }
}

/** The words that .NET, ODBC and JDBC use for the ways to sign in. */
export function signInOf(authentication: string | undefined, integrated: string | undefined): MssqlSignIn | undefined {
  const said = (authentication ?? '').toLowerCase().replaceAll(' ', '')
  if (/interactive|devicecode/.test(said)) return 'browser'
  if (/serviceprincipal/.test(said)) return 'app'
  if (/^activedirectory(?:default|integrated|managedidentity|msi)/.test(said)) return 'cli'
  if (/ntlm/.test(said) || /^(?:true|yes|sspi)$/i.test(integrated ?? '')) return 'windows'
  return undefined
}
