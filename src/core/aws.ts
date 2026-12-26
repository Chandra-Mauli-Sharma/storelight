import { execFile } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import { DbError } from './errors'

const run = promisify(execFile)

export interface AwsKeys {
  id: string
  secret: string
  token?: string
  /** When they stop working, in milliseconds. */
  until?: number
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex')
const mac = (key: string | Buffer, text: string): Buffer => createHmac('sha256', key).update(text).digest()

/** Signs a POST to the root of a service, as AWS asks for (Signature Version 4). `headers` are those to be sent, in small letters. */
export function signAws(keys: AwsKeys, { region, service, body, headers, now = new Date() }: { region: string; service: string; body: string; headers: Record<string, string>; now?: Date }): Record<string, string> {
  const time = now.toISOString().replace(/[-:]|\.\d+/g, '')
  const day = time.slice(0, 8)
  const all: Record<string, string> = { ...headers, 'x-amz-date': time, ...(keys.token ? { 'x-amz-security-token': keys.token } : {}) }
  const names = Object.keys(all).sort()
  const signed = names.join(';')
  const request = ['POST', '/', '', ...names.map((n) => `${n}:${all[n]!.trim()}`), '', signed, sha(body)].join('\n')
  const scope = `${day}/${region}/${service}/aws4_request`
  const key = mac(mac(mac(mac(`AWS4${keys.secret}`, day), region), service), 'aws4_request')
  const signature = mac(key, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${sha(request)}`).toString('hex')
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${keys.id}/${scope}, SignedHeaders=${signed}, Signature=${signature}` }
}

const encode = (text: string): string => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

/** What Amazon RDS takes in place of a password, for the next 15 minutes. */
export function rdsToken(keys: AwsKeys, { host, port, user, region, now = new Date() }: { host: string; port: number; user: string; region: string; now?: Date }): string {
  const time = now.toISOString().replace(/[-:]|\.\d+/g, '')
  const day = time.slice(0, 8)
  const scope = `${day}/${region}/rds-db/aws4_request`
  const query = Object.entries({
    Action: 'connect', DBUser: user, 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${keys.id}/${scope}`, 'X-Amz-Date': time, 'X-Amz-Expires': '900',
    ...(keys.token ? { 'X-Amz-Security-Token': keys.token } : {}), 'X-Amz-SignedHeaders': 'host',
  }).map(([name, value]) => `${encode(name)}=${encode(value)}`).sort().join('&')
  const request = ['GET', '/', query, `host:${host}:${port}`, '', 'host', sha('')].join('\n')
  const key = mac(mac(mac(mac(`AWS4${keys.secret}`, day), region), 'rds-db'), 'aws4_request')
  return `${host}:${port}/?${query}&X-Amz-Signature=${mac(key, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${sha(request)}`).toString('hex')}`
}

/** The region in the name of a database server of Amazon RDS. */
export const rdsRegion = (host: string): string | null => /\.([a-z]{2,3}(?:-[a-z]+)+-\d+)\.rds\.amazonaws\.com(?:\.cn)?$/i.exec(host)?.[1]?.toLowerCase() ?? null

/** The settings below [name] in a file of the AWS tools. */
export function awsSection(text: string, name: string): Record<string, string> {
  const out: Record<string, string> = {}
  let mine = false
  for (const line of text.split(/\r?\n/)) {
    const head = /^\s*\[\s*(?:profile\s+)?(.+?)\s*\]/.exec(line)
    if (head) { mine = head[1] === name; continue }
    // What is indented belongs to the line above it.
    const pair = mine ? /^([\w-]+)\s*=\s*(.*?)\s*$/.exec(line) : null
    if (pair) out[pair[1]!.toLowerCase()] = pair[2]!
  }
  return out
}

/**
 * The keys of a profile of the AWS tools. Those that are written in its file are read from there. For all others, such
 * as a sign-in through a browser or a role, the AWS command line tool knows how to get them.
 */
export async function awsProfileKeys(name: string): Promise<AwsKeys> {
  const read = (path: string): Promise<string> => readFile(path, 'utf8').catch(() => '')
  const [own, config] = await Promise.all([
    read(process.env['AWS_SHARED_CREDENTIALS_FILE'] || join(homedir(), '.aws', 'credentials')),
    read(process.env['AWS_CONFIG_FILE'] || join(homedir(), '.aws', 'config')),
  ])
  const written = { ...awsSection(config, name), ...awsSection(own, name) }
  if (written['aws_access_key_id'] && written['aws_secret_access_key'] && !written['role_arn']) {
    return { id: written['aws_access_key_id'], secret: written['aws_secret_access_key'], ...(written['aws_session_token'] ? { token: written['aws_session_token'] } : {}) }
  }
  if (!Object.keys(written).length) throw new DbError(`There is no AWS profile ${name} on this computer. Check its name in the file ~/.aws/config, or enter an access key.`, { code: 'NO_PROFILE' })
  // An app opened from the Finder does not get the PATH of the terminal.
  const path = [process.env['PATH'] ?? '', ...(process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin')])].join(delimiter)
  try {
    const { stdout } = await run(process.platform === 'win32' ? 'aws.exe' : 'aws', ['configure', 'export-credentials', '--profile', name, '--format', 'process'], { env: { ...process.env, PATH: path }, timeout: 30_000, windowsHide: true })
    const got = JSON.parse(stdout) as { AccessKeyId: string; SecretAccessKey: string; SessionToken?: string; Expiration?: string }
    return { id: got.AccessKeyId, secret: got.SecretAccessKey, ...(got.SessionToken ? { token: got.SessionToken } : {}), ...(got.Expiration ? { until: Date.parse(got.Expiration) } : {}) }
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') throw new DbError(`The profile ${name} needs the AWS command line tool to sign in, which was not found on this computer.`, { code: 'NO_AWS_TOOL' })
    const said = ((error as { stderr?: string }).stderr ?? '').trim().split('\n').filter(Boolean).at(-1) ?? ''
    if (/sso|token|expired|login|refresh/i.test(said)) throw new DbError(`The sign-in of the AWS profile ${name} has ended. Run this in a terminal, and connect again: aws sso login --profile ${name}`, { code: 'EXPIRED', detail: said })
    throw new DbError(`The AWS command line tool gave no keys for the profile ${name}.`, { code: 'NO_KEYS', ...(said ? { detail: said } : {}) })
  }
}
