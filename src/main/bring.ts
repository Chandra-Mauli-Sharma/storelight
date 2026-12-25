/** Finds the files in which other database programs keep their connections. They are only read. */
import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DbError } from '../core/errors'
import { readConnections, type Brought } from '../shared/bring'

const MOST = 20_000_000

async function read(path: string): Promise<string | undefined> {
  const found = await stat(path).catch(() => null)
  if (!found?.isFile() || found.size > MOST) return undefined
  const bytes = await readFile(path)
  // A property list may be in Apple's own binary form, which macOS can turn into text.
  if (bytes.subarray(0, 6).toString('latin1') === 'bplist') {
    if (process.platform !== 'darwin') return undefined
    return new Promise((resolve) => { execFile('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', path], { maxBuffer: MOST * 4 }, (error, out) => resolve(error ? undefined : out)) })
  }
  return bytes.toString('utf8')
}

/** The second file that belongs to one of these, if there is one. */
function besideOf(path: string): string | null {
  const name = basename(path)
  return name === 'dataSources.xml' ? join(dirname(path), 'dataSources.local.xml') : name === 'Connections.plist' ? join(dirname(path), 'ConnectionGroups.plist') : null
}

export async function bringFrom(path: string): Promise<Brought> {
  const text = await read(path)
  if (text === undefined) throw new DbError('This file cannot be read here. It may be too large, or in a form that only its own program knows.')
  const beside = besideOf(path)
  let found: Brought | null
  try {
    found = readConnections(path, text, beside ? await read(beside).catch(() => undefined) : undefined)
  } catch {
    throw new DbError('This file is damaged, or not in the form that its program writes.')
  }
  if (!found) throw new DbError('No connections were recognised in this file. Storelight reads those of DBeaver, TablePlus, DataGrip, MySQL Workbench, pgAdmin and PostgreSQL.')
  return found
}

const inside = async (folder: string): Promise<string[]> => (await readdir(folder).catch(() => [])).map((name) => join(folder, name))

async function places(home: string, platform: NodeJS.Platform): Promise<string[]> {
  const config = platform === 'darwin' ? join(home, 'Library/Application Support') : platform === 'win32' ? (process.env['APPDATA'] ?? join(home, 'AppData/Roaming')) : (process.env['XDG_CONFIG_HOME'] || join(home, '.config'))
  const beaver = platform === 'darwin' ? join(home, 'Library/DBeaverData') : platform === 'win32' ? join(config, 'DBeaverData') : join(process.env['XDG_DATA_HOME'] || join(home, '.local/share'), 'DBeaverData')
  const workspaces = [...(await inside(beaver)), join(home, '.var/app/io.dbeaver.DBeaverCommunity/data/DBeaverData/workspace6')].filter((p) => basename(p).startsWith('workspace'))
  const projects = (await Promise.all(workspaces.map(inside))).flat()
  const jet = (await inside(join(config, 'JetBrains'))).filter((p) => /^DataGrip/.test(basename(p)))
  // The newest version comes last, and an older one often holds the same connections.
  const grip = (await Promise.all(jet.toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true })).slice(-1).map((p) => inside(join(p, 'projects'))))).flat()
  return [
    ...projects.map((p) => join(p, '.dbeaver/data-sources.json')),
    ...['com.tinyapp.TablePlus', 'com.tinyapp.TablePlus-setapp'].map((n) => join(config, n, 'Data/Connections.plist')),
    ...grip.map((p) => join(p, '.idea/dataSources.xml')),
    platform === 'linux' ? join(home, '.mysql/workbench/connections.xml') : join(config, 'MySQL/Workbench/connections.xml'),
    process.env['PGSERVICEFILE'] || (platform === 'win32' ? join(config, 'postgresql/.pg_service.conf') : join(home, '.pg_service.conf')),
  ]
}

/** What is in the usual places on this computer. A file that cannot be read is left out. */
export async function findConnections(home = homedir(), platform = process.platform): Promise<Brought[]> {
  const found = await Promise.all((await places(home, platform)).map(async (path) => ((await stat(path).catch(() => null)) ? bringFrom(path).catch(() => null) : null)))
  return found.filter((f) => f !== null && f.connections.length + f.skipped.length > 0) as Brought[]
}
