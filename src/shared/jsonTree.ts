/** A value of JSON for showing it as a tree. Numbers stay as they are written, since large ones would be rounded. */
export interface JsonNode {
  /** The name in an object, or the place in a list. */
  key: string | number | null
  kind: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'
  /** What a single value says, and nothing for an object or a list. */
  text: string
  children: JsonNode[]
}

/** Reads JSON that has at least one object or list. Null when it is not JSON. */
export function jsonTree(text: string): JsonNode | null {
  if (!/^\s*[[{]/.test(text)) return null
  try { JSON.parse(text) } catch { return null }
  // The text is right, so that reading it again does not have to look for mistakes.
  const parts = text.match(/"(?:[^"\\]|\\.)*"|[[\]{},:]|[^\s[\]{},:"]+/g)!
  let at = 0
  const value = (key: string | number | null): JsonNode => {
    const part = parts[at++]!
    if (part === '{' || part === '[') {
      const node: JsonNode = { key, kind: part === '{' ? 'object' : 'array', text: '', children: [] }
      const end = part === '{' ? '}' : ']'
      while (parts[at] !== end) {
        if (parts[at] === ',') at++
        if (part === '{') {
          const name = JSON.parse(parts[at]!) as string
          at += 2
          node.children.push(value(name))
        } else node.children.push(value(node.children.length))
      }
      at++
      return node
    }
    if (part[0] === '"') return { key, kind: 'string', text: JSON.parse(part) as string, children: [] }
    return { key, kind: part === 'null' ? 'null' : part === 'true' || part === 'false' ? 'boolean' : 'number', text: part, children: [] }
  }
  return value(null)
}

/** How a place in JSON is written, such as items[0].name or ["first name"]. */
export const jsonPath = (keys: (string | number)[]): string =>
  keys.map((k, i) => (typeof k === 'number' ? `[${k}]` : /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(k) ? `${i ? '.' : ''}${k}` : `[${JSON.stringify(k)}]`)).join('')
