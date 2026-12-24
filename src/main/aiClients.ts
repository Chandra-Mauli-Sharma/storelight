/** Adds Storelight to the settings of AI tools that keep their MCP servers in a JSON file. */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { DbError } from '../core/errors'
import type { AiClient, AiClientId } from '../shared/types'

export interface Launch { command: string; args: string[] }
type Json = Record<string, unknown>
const NAME = 'storelight'
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** `appData` is ~/Library/Application Support on macOS, %APPDATA% on Windows and ~/.config on Linux. */
export const configFiles = (home: string, appData: string): Record<AiClientId, string> => ({
  'claude-desktop': join(appData, 'Claude', 'claude_desktop_config.json'),
  cursor: join(home, '.cursor', 'mcp.json'),
})

async function read(path: string): Promise<Json> {
  let text: string
  try { text = await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  if (!text.trim()) return {}
  let value: unknown
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { value = null }
  // A file with comments or a mistake in it would lose something when it is written again.
  if (!isObject(value) || (value['mcpServers'] !== undefined && !isObject(value['mcpServers']))) throw new DbError(`${path} could not be read as JSON, so it was left alone. Add Storelight by hand with the text under “Another tool”.`)
  return value
}

export async function clientStates(files: Record<AiClientId, string>, launch: Launch): Promise<AiClient[]> {
  return Promise.all((Object.keys(files) as AiClientId[]).map(async (id): Promise<AiClient> => {
    const file = files[id]
    if (!existsSync(dirname(file))) return { id, file, state: 'missing' }
    const servers = (await read(file).catch((): Json => ({})))['mcpServers']
    const entry = isObject(servers) ? servers[NAME] : undefined
    if (!isObject(entry)) return { id, file, state: 'none' }
    return { id, file, state: entry['command'] === launch.command && JSON.stringify(entry['args'] ?? []) === JSON.stringify(launch.args) ? 'added' : 'outdated' }
  }))
}

/** Adds or removes only our own entry. Everything else in the file stays as it is. */
export async function changeClient(file: string, launch: Launch | null): Promise<void> {
  const config = await read(file)
  const servers = { ...(config['mcpServers'] as Json | undefined) }
  if (launch) servers[NAME] = { ...(isObject(servers[NAME]) ? servers[NAME] : {}), command: launch.command, args: launch.args }
  else delete servers[NAME]
  await mkdir(dirname(file), { recursive: true })
  // The file can be a link into a folder of settings that is kept elsewhere, and it can hold keys of other servers.
  const target = await realpath(file).catch(() => file)
  const mode = await stat(target).then((s) => s.mode & 0o777, () => 0o600)
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify({ ...config, mcpServers: servers }, null, 2)}\n`, { mode })
  await rename(temporary, target)
}
