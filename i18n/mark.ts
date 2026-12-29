import { parseSync, type Plugin } from 'vite'

/**
 * Puts the words of the interface through `t` while the app is built, so that the code itself stays in plain English.
 * Only what stands in the code is marked. What comes from a database never is, whatever it says.
 */
interface Node { type: string; start: number; end: number; [key: string]: unknown }
interface Edit { at: number; to: number; text: string }

/** Properties and attributes that hold words for people. */
const WORDS = new Set(['title', 'heading', 'aria-label', 'placeholder', 'label', 'alt', 'body', 'confirm', 'dismiss', 'other', 'note', 'empty', 'hint', 'help', 'waits'])
const LETTERS = /\p{L}{2}/u
/** A sentence or a name with more than one word, and not a statement of SQL. */
const PROSE = /^(?:(?!(?:[A-Z]{2,})\b)|(?:AI|MCP|CSV|JSON|NULL|PDF|SQL|SSH|URL|TLS|XML)\b)[A-Z][^\n;=]*\s\S/

export interface Marked { code: string; keys: string[] }

export function mark(source: string, file: string): Marked {
  const { program } = parseSync(file, source, { lang: file.endsWith('x') ? 'tsx' : 'ts' })
  const edits: Edit[] = []
  const keys = new Set<string>()
  const add = (at: number, text: string, to = at): void => void edits.push({ at, to, text })
  const found = (text: string): boolean => {
    const key = text.trim()
    if (!LETTERS.test(key.replace(/\{\d+\}/g, ''))) return false
    keys.add(key)
    return true
  }

  const nodes = (n: Node): Node[] => Object.entries(n).flatMap(([k, v]) => (k === 'type' || !v || typeof v !== 'object' ? [] : Array.isArray(v) ? (v as Node[]).filter((x) => x && typeof x.type === 'string') : typeof (v as Node).type === 'string' ? [v as Node] : []))
  const each = (n: Node): void => { for (const child of nodes(n)) walk(child) }

  /** Text that is written here, or the parts of a template. */
  const literal = (n: Node, sure: boolean): boolean => {
    if (n.type === 'Literal' && typeof n['value'] === 'string') {
      if ((!sure && !PROSE.test(n['value'])) || /\{\d+\}/.test(n['value']) || !found(n['value'])) return false
      add(n.start, '__t('); add(n.end, ')')
      return true
    }
    if (n.type !== 'TemplateLiteral') return false
    const parts = n['quasis'] as (Node & { value: { cooked: string } })[]
    const holes = n['expressions'] as Node[]
    const text = parts.map((q, i) => `${q.value.cooked}${i < holes.length ? `{${i}}` : ''}`).join('')
    if (parts.some((q) => /\{\d+\}/.test(q.value.cooked)) || (!sure && !PROSE.test(text)) || !found(text)) { for (const h of holes) walk(h); return true }
    let at = n.start
    let before = `__t(${JSON.stringify(text)}`
    for (const h of holes) { add(at, `${before}, (`, h.start); if (sure) words(h); else walk(h); at = h.end; before = ')' }
    add(at, `${before})`, n.end)
    return true
  }
  /** An expression whose result is read by a person. */
  const words = (n: Node): void => {
    if (literal(n, true)) return
    if (n.type === 'ConditionalExpression') { walk(n['test'] as Node); words(n['consequent'] as Node); words(n['alternate'] as Node) }
    else if (n.type === 'LogicalExpression') { if (n['operator'] === '&&') walk(n['left'] as Node); else words(n['left'] as Node); words(n['right'] as Node) }
    else if (n.type === 'ParenthesizedExpression') words(n['expression'] as Node)
    else walk(n)
  }

  const clean = (text: string): string => {
    const lines = text.split(/\r?\n/)
    return lines.map((l, i) => (i ? l.replace(/^[ \t]+/, '') : l)).map((l, i) => (i < lines.length - 1 ? l.replace(/[ \t]+$/, '') : l)).filter(Boolean).join(' ')
  }
  /** `<p>Up to {n} rows</p>` becomes one sentence with a place for the number, so that another language can move it. */
  const children = (n: Node): void => {
    const all = n['children'] as Node[]
    const said = (c: Node): string => (c.type === 'JSXText' ? clean(c['value'] as string) : '')
    if (!all.some((c) => c.type === 'JSXText' && LETTERS.test(decode(said(c))))) { for (const c of all) walk(c); return }
    const isEmpty = (c: Node): boolean => c.type === 'JSXExpressionContainer' && (c['expression'] as Node).type === 'JSXEmptyExpression'
    let [first, last] = [0, all.length - 1]
    // An icon in front is no part of the sentence.
    const aside = (c: Node): boolean => isEmpty(c) || (c.type === 'JSXText' && !said(c).trim()) || (c.type === 'JSXElement' && /^<(?:Icon|span className="spinner"|input|select)\b/.test(source.slice(c.start, c.end)))
    while (aside(all[first]!)) walk(all[first++]!)
    while (aside(all[last]!)) walk(all[last--]!)
    const kept = all.slice(first, last + 1).filter((c) => !isEmpty(c))
    let hole = 0
    const text = kept.map((c) => (c.type === 'JSXText' ? decode(said(c)) : `{${hole++}}`)).join('')
    if (!found(text)) { for (const c of kept) walk(c); return }
    const [from, to] = [all[first]!.start, all[last]!.end]
    let at = from
    let before = `{__m(${JSON.stringify(text)}`
    for (const c of kept.filter((k) => k.type !== 'JSXText')) {
      const inner = c.type === 'JSXExpressionContainer' ? (c['expression'] as Node) : c
      add(at, `${before}, (`, inner.start)
      if (c === inner) walk(c); else words(inner)
      at = inner.end
      before = ')'
    }
    add(at, `${before})}`, to)
  }

  const walk = (n: Node): void => {
    switch (n.type) {
      case 'ImportDeclaration': case 'ExportAllDeclaration': case 'TSTypeAliasDeclaration': case 'TSInterfaceDeclaration': case 'TSTypeAnnotation': case 'TSTypeParameterInstantiation': case 'TSTypeParameterDeclaration': case 'TaggedTemplateExpression': return
      case 'TSAsExpression': case 'TSSatisfiesExpression': case 'TSNonNullExpression': return walk(n['expression'] as Node)
      case 'BinaryExpression': if (n['operator'] !== '+') { for (const side of [n['left'], n['right']] as Node[]) if (side.type !== 'Literal') walk(side); return } return each(n)
      case 'VariableDeclarator': {
        const made = n['init'] as Node | null
        if (!made) return
        // What rows are called here, such as "document".
        if (!/[nN]oun$/.test(String((n['id'] as Node)['name']))) return walk(made)
        return words(made.type === 'ArrowFunctionExpression' ? (made['body'] as Node) : made)
      }
      case 'SwitchCase': for (const c of n['consequent'] as Node[]) walk(c); return
      case 'MemberExpression': return walk(n['object'] as Node)
      case 'JSXElement': walk(n['openingElement'] as Node); return children(n)
      case 'JSXFragment': return children(n)
      case 'JSXExpressionContainer': return words(n['expression'] as Node)
      case 'JSXAttribute': {
        const value = n['value'] as Node | null
        if (!value) return
        const name = String((n['name'] as Node)['name'])
        if (!WORDS.has(name)) { if (value.type === 'JSXExpressionContainer') walk(value['expression'] as Node); return }
        if (value.type === 'JSXExpressionContainer') return words(value['expression'] as Node)
        if (value.type !== 'Literal') return walk(value)
        const text = decode(value['value'] as string)
        if (found(text)) add(value.start, `{__t(${JSON.stringify(text)})}`, value.end)
        return
      }
      case 'Property': {
        const key = n['key'] as Node
        if (n['computed']) walk(key)
        if (!n['shorthand'] && WORDS.has(String(key['name'] ?? key['value']))) return words(n['value'] as Node)
        return walk(n['value'] as Node)
      }
      case 'CallExpression': {
        const [called, args] = [n['callee'] as Node, n['arguments'] as Node[]]
        walk(called)
        const name = String(called['name'] ?? (called['property'] as Node | undefined)?.['name'] ?? '')
        // These look for text or take it apart, so it has to stay as it is.
        if (/^(?:includes|indexOf|startsWith|endsWith|split|match|test|has|getItem|setItem|removeItem|querySelector|closest|matches|getAttribute)$/.test(name)) { for (const a of args) if (a.type !== 'Literal') walk(a); return }
        for (const a of args) if (a === args[0] && (name === 'toast' || name === 'setProblem')) words(a); else walk(a)
        return
      }
      case 'Literal': case 'TemplateLiteral': if (!literal(n, false) && n.type === 'TemplateLiteral') each(n); return
      default: each(n)
    }
  }
  walk(program as unknown as Node)
  if (!keys.size) return { code: source, keys: [] }
  // Stable, so that what was added first at one place stays first.
  const order = edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.at - b.at || a.i - b.i)
  let [code, at] = ['', 0]
  for (const e of order) { code += source.slice(at, e.at) + e.text; at = Math.max(at, e.to) }
  return { code: code + source.slice(at), keys: [...keys] }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }
const decode = (text: string): string => text.replace(/&(\w+);/g, (all, name: string) => ENTITIES[name] ?? all)

/** Files whose words people read. */
export const isInterface = (file: string): boolean => /\/src\/(?:renderer\/src|shared)\/[\w/]+\.tsx?$/.test(file) && !/\/words(?:\/|\.ts)|\/(?:assistant|sample|languages)\.ts$/.test(file)

export const words = (): Plugin => ({
  name: 'words', enforce: 'pre',
  transform(source, id) {
    const file = id.split('?')[0]!.replaceAll('\\', '/')
    if (!isInterface(file)) return null
    const { code, keys } = mark(source, file)
    return keys.length ? { code: `import { t as __t, m as __m } from ${JSON.stringify(new URL('../src/renderer/src/words.ts', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1'))}\n${code}`, map: null } : null
  },
})
