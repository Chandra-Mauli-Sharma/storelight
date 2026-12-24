import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio'
import { app, net, safeStorage } from 'electron'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { DbError } from '../core/errors'
import { urlProblem } from '../shared/assistant'
import { isAddress, MAX_SERVERS, readVariables, splitCommand, toolNames, type ToolQuestion, type ToolServer, type ToolServerState } from '../shared/askTools'
import { canEncrypt } from './profiles'
import { inFolder, JsonFile } from './store'

interface Stored extends ToolServer { /** Encrypted with a key held in the system keychain. */ secret?: string }
interface Open { client: Client; tools: { name: string; description: string; input: Record<string, unknown> }[] }
export interface AskTool {
  name: string
  description: string
  input: Record<string, unknown>
  /** What the person sees. */
  label: string
  run(input: unknown, signal: AbortSignal): Promise<string>
}

const CONNECT_MS = 30_000
const CALL_MS = 60_000
const ANSWER_MS = 5 * 60_000
const MAX_TEXT = 60_000
const MAX_TOOLS = 100

/** An app that is not started from a terminal does not know where tools such as npx are. */
function searchPath(): string {
  const now = process.env['PATH'] ?? ''
  if (process.platform === 'win32') return now
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local/bin'), join(homedir(), '.volta/bin'), join(homedir(), '.bun/bin')]
  return [...now.split(delimiter), ...extra.filter((p) => !now.split(delimiter).includes(p))].filter(Boolean).join(delimiter)
}

export class ToolServers {
  private readonly file: JsonFile<Stored[]>
  private readonly open = new Map<string, Promise<Open>>()
  private readonly questions = new Map<string, (allow: boolean, always: boolean) => void>()

  constructor(folder: string, private readonly tell: (channel: 'tool-question' | 'tool-question-ended', value: unknown) => void) {
    this.file = new JsonFile<Stored[]>(inFolder(folder, 'ask-tools.json'), [], (raw) => {
      if (!Array.isArray(raw)) throw new Error('Expected a list')
      return raw as Stored[]
    })
  }

  list(): ToolServerState[] {
    return this.file.get().map(({ secret, ...s }) => ({ ...s, hasSecret: secret !== undefined }))
  }

  /** Connects first, so that only a server that works is kept. An empty secret keeps the one there is. Returns the names of its tools. */
  async save(raw: ToolServer, typed: string): Promise<string[]> {
    const all = this.file.get()
    const before = all.find((s) => s.id === raw.id)
    if (!before && all.length >= MAX_SERVERS) throw new DbError(`There can be up to ${MAX_SERVERS} servers.`)
    const next: Stored = { id: String(raw.id), name: String(raw.name).trim().slice(0, 60), target: String(raw.target).trim().slice(0, 4000), on: raw.on === true, allowed: raw.allowed.filter((t) => typeof t === 'string') }
    if (!next.name) throw new DbError('Enter a name.')
    if (!next.target) throw new DbError('Enter a command or an address.')
    // A token or an allowance was given to the server as it was.
    const same = before?.target === next.target
    if (!same) next.allowed = []
    if (typed) {
      if (!(await canEncrypt())) throw new DbError('There is no keychain on this computer to keep the secret in, so it was not saved.')
      next.secret = (await safeStorage.encryptStringAsync(typed)).toString('base64')
    } else if (same && before?.secret) next.secret = before.secret
    await this.close(next.id)
    const keep = async (): Promise<void> => this.file.set([...this.file.get().filter((s) => s.id !== next.id), next].sort((a, b) => a.name.localeCompare(b.name)))
    if (!next.on) { await keep(); return [] }
    const { tools } = await this.connect(next)
    await keep()
    return tools.map((t) => t.name)
  }

  async remove(id: string): Promise<void> {
    await this.close(id)
    await this.file.set(this.file.get().filter((s) => s.id !== id))
  }

  private connect(server: Stored): Promise<Open> {
    const known = this.open.get(server.id)
    if (known) return known
    const opening = this.dial(server)
    this.open.set(server.id, opening)
    opening.catch(() => { if (this.open.get(server.id) === opening) this.open.delete(server.id) })
    return opening
  }

  private async dial(server: Stored): Promise<Open> {
    let secret = ''
    if (server.secret) {
      try { secret = (await safeStorage.decryptStringAsync(Buffer.from(server.secret, 'base64'))).result } catch { throw new DbError(`The secret of ${server.name} could not be unlocked from the keychain. Enter it again.`) }
    }
    const client = new Client({ name: 'storelight', version: app.getVersion() })
    try {
      if (isAddress(server.target)) {
        const problem = urlProblem(server.target, secret !== '')
        if (problem) throw new DbError(problem)
        await client.connect(new StreamableHTTPClientTransport(new URL(server.target), {
          fetch: ((input: string | URL, init?: RequestInit) => net.fetch(String(input), { ...init, credentials: 'omit' } as Parameters<typeof net.fetch>[1])) as typeof fetch,
          ...(secret ? { requestInit: { headers: { authorization: `Bearer ${secret}` } } } : {}),
        }), { timeout: CONNECT_MS })
      } else {
        const [command, ...args] = splitCommand(server.target)
        await client.connect(new StdioClientTransport({ command: command!, args, env: { ...getDefaultEnvironment(), PATH: searchPath(), ...readVariables(secret) }, stderr: 'ignore' }), { timeout: CONNECT_MS })
      }
      const { tools } = await client.listTools(undefined, { timeout: CONNECT_MS })
      client.onclose = () => this.open.delete(server.id)
      return { client, tools: tools.slice(0, MAX_TOOLS).map((t) => ({ name: t.name, description: (t.description ?? t.title ?? '').slice(0, 1000), input: t.inputSchema as Record<string, unknown> })) }
    } catch (error) {
      await client.close().catch(() => {})
      if (error instanceof DbError) throw error
      const message = (error as Error).message
      throw new DbError(`${server.name} did not start. ${/ENOENT/.test(message) ? `The command ${splitCommand(server.target)[0]} was not found.` : /\b401\b|unauthor/i.test(message) ? 'It asks for a token.' : message}`)
    }
  }

  /** The tools of every server that is on. One that does not answer is left out, and `failed` hears why. */
  async tools(failed: (server: string, error: unknown) => void): Promise<AskTool[]> {
    const on = this.file.get().filter((s) => s.on)
    const found = (await Promise.all(on.map(async (server) => {
      try { return (await this.connect(server)).tools.map((tool) => ({ server, tool })) } catch (error) { failed(server.name, error); return [] }
    }))).flat()
    const names = toolNames(found.map((f) => ({ server: f.server.name, tool: f.tool.name })))
    return found.map(({ server, tool }, i) => ({
      name: names[i]!, description: tool.description, input: tool.input, label: `${server.name}: ${tool.name}`,
      run: (input, signal) => this.call(server.id, tool.name, input, signal),
    }))
  }

  private async call(id: string, tool: string, input: unknown, signal: AbortSignal): Promise<string> {
    const server = this.file.get().find((s) => s.id === id)
    if (!server?.on) throw new DbError('The person turned this server off.')
    if (!server.allowed.includes(tool)) await this.question(server, tool, input, signal)
    const { client } = await this.connect(server)
    const answer = await client.callTool({ name: tool, arguments: (input ?? {}) as Record<string, unknown> }, { signal, timeout: CALL_MS })
    const parts = 'content' in answer && Array.isArray(answer.content) ? answer.content as { type: string; text?: string }[] : []
    const text = parts.map((p) => (p.type === 'text' ? (p.text ?? '') : `(${p.type}, which cannot be shown here)`)).join('\n') || 'Done.'
    const cut = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n(The rest was cut.)` : text
    if (answer.isError) throw new DbError(cut)
    return cut
  }

  private async question(server: Stored, tool: string, input: unknown, signal: AbortSignal): Promise<void> {
    const id = crypto.randomUUID()
    const { allow, always } = await new Promise<{ allow: boolean; always: boolean }>((resolve) => {
      const done = (yes: boolean, forever = false): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        this.questions.delete(id)
        this.tell('tool-question-ended', id)
        resolve({ allow: yes, always: forever })
      }
      const cancel = (): void => done(false)
      const timer = setTimeout(cancel, ANSWER_MS)
      signal.addEventListener('abort', cancel, { once: true })
      this.questions.set(id, done)
      if (signal.aborted) return cancel()
      this.tell('tool-question', { id, server: server.name, tool, input: JSON.stringify(input ?? {}, null, 2) } satisfies ToolQuestion)
    })
    if (!allow) throw new DbError('The person did not allow this. Do not try it again unless they ask.')
    // Kept only when the server is still the one that was asked about.
    if (always) await this.file.set(this.file.get().map((s) => (s.id === server.id && s.target === server.target ? { ...s, allowed: [...new Set([...s.allowed, tool])] } : s)))
  }

  answer(id: string, allow: boolean, always: boolean): void {
    this.questions.get(id)?.(allow, always)
  }

  private async close(id: string): Promise<void> {
    const open = this.open.get(id)
    this.open.delete(id)
    await open?.then((o) => o.client.close(), () => {}).catch(() => {})
  }
  async stop(): Promise<void> {
    for (const done of this.questions.values()) done(false, false)
    await Promise.all([...this.open.keys()].map((id) => this.close(id)))
    await this.file.settled()
  }
}
