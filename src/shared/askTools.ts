/** MCP servers that a person lets Ask AI use, next to the database. */
export interface ToolServer {
  id: string
  name: string
  /** A command to start on this computer, or the address of a server. */
  target: string
  on: boolean
  /** Names of its tools that run without a question. */
  allowed: string[]
}
/** `secret` holds NAME=value lines for a command, or the token for an address. It never comes back out. */
export interface ToolServerState extends ToolServer { hasSecret: boolean }
export interface ToolQuestion {
  id: string
  server: string
  tool: string
  input: string
}

export const MAX_SERVERS = 20
export const isAddress = (target: string): boolean => /^https?:\/\//i.test(target.trim())

/** Splits a command line the way a shell does, without running anything in it. */
export function splitCommand(line: string): string[] {
  const parts: string[] = []
  let part: string | null = null
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quote) {
      if (c === quote) quote = ''
      else if (c === '\\' && quote === '"' && /["\\]/.test(line[i + 1] ?? '')) part += line[++i]!
      else part += c
    } else if (c === '"' || c === "'") { quote = c; part ??= '' }
    else if (/\s/.test(c)) { if (part !== null) parts.push(part); part = null }
    else part = (part ?? '') + c
  }
  if (quote) throw new Error('A quote in the command is not closed.')
  if (part !== null) parts.push(part)
  return parts
}

/** Reads NAME=value lines. */
export function readVariables(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!m) throw new Error('Write each variable as NAME=value, on a line of its own.')
    out[m[1]!] = m[2]!.trim().replace(/^(["'])(.*)\1$/, '$2')
  }
  return out
}

/** Names of tools as every AI service takes them, each different. */
export function toolNames(all: { server: string; tool: string }[]): string[] {
  const used = new Set<string>(['run_query'])
  return all.map(({ server, tool }) => {
    const clean = (s: string): string => s.replace(/[^A-Za-z0-9_-]+/g, '_')
    const base = `${clean(server).slice(0, 20)}__${clean(tool)}`.slice(0, 60)
    let name = base
    for (let n = 2; used.has(name); n++) name = `${base}_${n}`
    used.add(name)
    return name
  })
}
