/** Backs up and restores PostgreSQL with its own programs, which know every kind of object it has. */
import { execFile, spawn } from 'node:child_process'
import { access, constants, readdir } from 'node:fs/promises'
import { devNull, homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import type { ConnectionProfile, Secrets } from '../shared/types'
import { DbError } from './errors'

const run = promisify(execFile)

async function folders(): Promise<string[]> {
  const inside = async (parent: string, tail: string, only = /./): Promise<string[]> =>
    (await readdir(parent).catch(() => [])).filter((n) => only.test(n)).map((n) => join(parent, n, tail))
  const path = (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)
  if (process.platform === 'win32') {
    return [...path, ...(await inside(join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'PostgreSQL'), 'bin'))]
  }
  // An app opened from the Finder does not get the PATH of the terminal.
  return [
    ...path,
    '/opt/homebrew/bin', '/usr/local/bin',
    ...(await inside('/opt/homebrew/opt', 'bin', /^(?:libpq|postgresql)/)), ...(await inside('/usr/local/opt', 'bin', /^(?:libpq|postgresql)/)),
    ...(await inside('/Applications/Postgres.app/Contents/Versions', 'bin')), ...(await inside('/Library/PostgreSQL', 'bin')), ...(await inside('/usr/lib/postgresql', 'bin')),
  ]
}

/** The newest copy on this computer. pg_dump cannot read a server newer than itself. */
export async function findPgTool(name: 'pg_dump' | 'psql', server: number): Promise<string> {
  let best: { path: string; major: number } | null = null
  for (const folder of new Set(await folders())) {
    const path = join(folder, process.platform === 'win32' ? `${name}.exe` : name)
    if (!(await access(path, constants.X_OK).then(() => true, () => false))) continue
    const version = await run(path, ['--version']).then((r) => Number(/(\d+)(?:\.\d+)?/.exec(r.stdout)?.[1]), () => 0)
    if (version > (best?.major ?? 0)) best = { path, major: version }
  }
  const install = process.platform === 'darwin' ? 'Install it with "brew install libpq", then try again.'
    : process.platform === 'win32' ? 'Install the PostgreSQL command line tools from postgresql.org, then try again.' : 'Install the PostgreSQL client package of your system, then try again.'
  if (!best) throw new DbError(`PostgreSQL's ${name} program was not found on this computer. ${install}`, { code: 'PG_TOOL_MISSING' })
  if (name === 'pg_dump' && best.major < server) throw new DbError(`The pg_dump on this computer is version ${best.major}, and the server is version ${server}. It has to be at least as new. ${install}`, { code: 'PG_TOOL_OLD' })
  return best.path
}

const home = (path: string): string => (/^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path)

function environment(profile: ConnectionProfile, secrets: Secrets, database: string, port: number | null): NodeJS.ProcessEnv {
  const { tls } = profile
  // Settings come through the environment, because everyone on this computer can see a command line.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PG')))
  Object.assign(env, {
    PGHOST: profile.host, PGPORT: String(port ?? profile.port), PGUSER: profile.user, PGDATABASE: database, PGPASSWORD: secrets.password ?? '',
    PGSSLMODE: { disable: 'disable', prefer: 'prefer', require: 'require', verify: 'verify-full' }[tls.mode], PGCONNECT_TIMEOUT: String(Math.ceil(profile.connectTimeoutMs / 1000)),
    PGCLIENTENCODING: 'UTF8', PGAPPNAME: 'Storelight', PGPASSFILE: devNull,
    ...(profile.readOnly ? { PGOPTIONS: '-c default_transaction_read_only=on' } : {}),
  })
  // The name stays the real one, so that the certificate can still be checked through a tunnel.
  if (port !== null) env['PGHOSTADDR'] = '127.0.0.1'
  if (tls.mode === 'verify') env['PGSSLROOTCERT'] = tls.caPath ? home(tls.caPath) : 'system'
  if (tls.mode !== 'disable' && tls.certPath) env['PGSSLCERT'] = home(tls.certPath)
  if (tls.mode !== 'disable' && tls.keyPath) env['PGSSLKEY'] = home(tls.keyPath)
  return env
}

export interface PgJob {
  profile: ConnectionProfile
  secrets: Secrets
  database: string
  /** The local end of an SSH tunnel, when there is one. */
  port: number | null
  server: number
  signal: AbortSignal
}

async function tool(name: 'pg_dump' | 'psql', args: string[], job: PgJob, input: Readable | null, output: Writable | null): Promise<void> {
  const path = await findPgTool(name, job.server)
  job.signal.throwIfAborted()
  const child = spawn(path, args, { env: environment(job.profile, job.secrets, job.database, job.port), stdio: [input ? 'pipe' : 'ignore', output ? 'pipe' : 'ignore', 'pipe'] })
  let problems = ''
  child.stderr!.setEncoding('utf8').on('data', (text: string) => { problems = (problems + text).slice(0, 20_000) })
  const stop = (): void => void child.kill()
  job.signal.addEventListener('abort', stop, { once: true })
  const ended = new Promise<number | null>((resolve, reject) => { child.on('error', reject); child.on('close', resolve) })
  try {
    const moved = Promise.all([
      input && pipeline(input, child.stdin!).catch((error: NodeJS.ErrnoException) => {
        // psql stops reading at the first error, and says why itself.
        if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') { child.kill(); throw error }
      }),
      output && pipeline(child.stdout!, output).catch((error: unknown) => { child.kill(); throw error }),
    ])
    const [code] = await Promise.all([ended, moved])
    job.signal.throwIfAborted()
    if (code !== 0) {
      const first = problems.split('\n').find((l) => /error|fatal/i.test(l)) ?? problems.split('\n')[0]
      throw new DbError((first ?? '').replace(/^(?:psql|pg_dump)(?::<stdin>:\d+)?:\s*(?:error:\s*)?/i, '').replace(/^ERROR:\s*/, '') || `${name} failed.`, { detail: problems.trim().slice(0, 2000) })
    }
  } finally {
    job.signal.removeEventListener('abort', stop)
  }
}

/** Accounts often differ between servers, so owners and rights are left out. */
export const pgBackup = (job: PgJob, output: Writable): Promise<void> => tool('pg_dump', ['--no-password', '--no-owner', '--no-privileges'], job, null, output)
export const pgRestore = (job: PgJob, input: Readable): Promise<void> =>
  tool('psql', ['--no-password', '--no-psqlrc', '--quiet', '--single-transaction', '--set=ON_ERROR_STOP=1', '--file=-'], job, input, null)
