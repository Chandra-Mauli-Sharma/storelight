export type PluginKind = 'copyAs' | 'show' | 'editor'
export interface PluginPart { kind: PluginKind; name: string }
export interface Plugin {
  id: string
  name: string
  description: string
  source: string
  on: boolean
  /** What it adds, in the order of its code. Read by running it once when it was saved. */
  adds: PluginPart[]
}
/** What a plugin says about itself when its code runs. */
export type PluginAnswer = { about: { name: string; description: string }; adds: PluginPart[] } | { text: string } | { error: string; line?: number }

export const KINDS: Record<PluginKind, string> = { copyAs: 'Copy as', show: 'Show rows as', editor: 'Change a query' }
export const MOST_PLUGINS = 50
const MAX_SOURCE = 500_000
const MAX_TEXT = 50_000_000
const plain = (value: unknown, most: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, most) : '')

/** Everything here comes from the code of a plugin, or from a file, so nothing is taken as it is. */
export function readParts(raw: unknown): PluginPart[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, 20).map((p) => ({ kind: (p as PluginPart)?.kind, name: plain((p as PluginPart)?.name, 60) || 'No name' })).filter((p) => Object.hasOwn(KINDS, p.kind))
}
export function readPlugin(raw: unknown): Plugin {
  const p = (raw ?? {}) as Partial<Plugin>
  const name = plain(p.name, 60)
  if (typeof p.id !== 'string' || !/^[\w-]{1,64}$/.test(p.id) || !name) throw new Error('Give the plugin a name.')
  if (typeof p.source !== 'string' || !p.source.trim()) throw new Error('The plugin has no code.')
  if (p.source.length > MAX_SOURCE) throw new Error('A plugin can have up to 500 KB of code.')
  return { id: p.id, name, description: plain(p.description, 300), source: p.source, on: p.on !== false, adds: readParts(p.adds) }
}
/** The plugins of a file. One that cannot be read is left out, so that the rest still work. */
export const readPlugins = (raw: unknown): Plugin[] => {
  if (!Array.isArray(raw)) throw new Error('Expected a list')
  return raw.flatMap((p) => { try { return [readPlugin(p)] } catch { return [] } })
}
export function withPlugin(all: Plugin[], raw: unknown): Plugin[] {
  const next = readPlugin(raw)
  const rest = all.filter((p) => p.id !== next.id)
  if (rest.length >= MOST_PLUGINS) throw new Error(`There is room for ${MOST_PLUGINS} plugins. Remove one first.`)
  return [...rest, next].sort((a, b) => a.name.localeCompare(b.name))
}

/** What came back from the page that runs the code. */
export function readAnswer(raw: unknown): PluginAnswer {
  const a = (raw ?? {}) as Record<string, unknown>
  if (typeof a['error'] === 'string') return { error: plain(a['error'].replace(/^Uncaught (?=\w*Error)/, ''), 400), ...(typeof a['line'] === 'number' && a['line'] > 0 ? { line: a['line'] } : {}) }
  if (typeof a['text'] === 'string') return a['text'].length > MAX_TEXT ? { error: 'It gave back more than 50 million characters.' } : { text: a['text'] }
  if (Array.isArray(a['adds'])) {
    const about = (a['about'] ?? {}) as Record<string, unknown>
    return { about: { name: plain(about['name'], 60), description: plain(about['description'], 300) }, adds: readParts(a['adds']) }
  }
  return { error: 'It gave back nothing that can be used.' }
}

export const EXAMPLE = `storelight.about({ name: 'My plugin', description: 'What it does, in a few words' })

// A way to copy rows. It is under "Copy" below a table and in the menu of a cell.
storelight.copyAs({
  name: 'Jira table',
  write({ columns, rows }) {
    const line = (cells, mark) => mark + cells.map((c) => c ?? '').join(mark) + mark
    return [line(columns.map((c) => c.name), '||'), ...rows.map((r) => line(r, '|'))].join('\\n')
  },
})

// A way to look at rows. It is under "Plugins" below a table.
storelight.show({
  name: 'Cards',
  html({ columns, rows }) {
    const { escape } = storelight
    return rows.slice(0, 200).map((r) => '<p>' + columns.map((c, i) => '<b>' + escape(c.name) + '</b> ' + escape(r[i])).join('<br>') + '</p>').join('<hr>')
  },
})

// A change to the query. It is under "Plugins" above the editor.
storelight.editor({
  name: 'Say who wrote it',
  change({ sql, engine, database }) {
    return '-- For ' + database + '\\n' + sql
  },
})
`
