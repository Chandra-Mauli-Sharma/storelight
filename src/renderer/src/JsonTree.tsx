import { useMemo, useState, type ReactElement } from 'react'
import { jsonPath, jsonTree, type JsonNode } from '../../shared/jsonTree'
import { Icon } from './icons'
import { api } from './request'
import { toast } from './state'

/** Longer lists and objects show the rest on request, so that a large value opens at once. */
const STEP = 100

export function JsonTree({ text }: { text: string }): ReactElement | null {
  const root = useMemo(() => jsonTree(text), [text])
  return root && <div className="json-tree" role="tree" aria-label="JSON"><Children node={root} path={[]} /></div>
}

function Children({ node, path }: { node: JsonNode; path: (string | number)[] }): ReactElement {
  const [shown, setShown] = useState(STEP)
  if (!node.children.length) return <p className="muted">{node.kind === 'array' ? 'An empty list' : 'An empty object'}</p>
  return (
    <>
      {node.children.slice(0, shown).map((c) => <Entry key={c.key} node={c} path={[...path, c.key!]} />)}
      {node.children.length > shown && <button className="link" onClick={() => setShown(shown + STEP * 10)}>Show more of {node.children.length.toLocaleString('en-US')}</button>}
    </>
  )
}

function Entry({ node, path }: { node: JsonNode; path: (string | number)[] }): ReactElement {
  const inside = node.kind === 'object' || node.kind === 'array'
  const [open, setOpen] = useState(path.length < 3 && node.children.length <= STEP)
  const copy = (text: string, what: string): void => { void api.copy(text); toast(`Copied ${what}`) }
  return (
    <div role="treeitem" aria-expanded={inside ? open : undefined} aria-label={String(node.key)}>
      <div className="json-row">
        {inside ? <button className="json-key" aria-label={`${open ? 'Close' : 'Open'} ${node.key}`} onClick={() => setOpen(!open)}><Icon name="chevron" size={11} />{node.key}</button> : <span className="json-key">{node.key}</span>}
        {inside ? <span className="muted">{node.kind === 'array' ? `${node.children.length} ${node.children.length === 1 ? 'item' : 'items'}` : `${node.children.length} ${node.children.length === 1 ? 'field' : 'fields'}`}</span>
          : <span className="json-value" data-kind={node.kind}>{node.kind === 'string' && !node.text ? 'empty' : node.text}</span>}
        <button className="icon-button" aria-label={`Copy the path of ${node.key}`} title={`Copy the path ${jsonPath(path)}`} onClick={() => copy(jsonPath(path), jsonPath(path))}><Icon name="copy" size={12} /></button>
      </div>
      {inside && open && <div className="json-inside" role="group"><Children node={node} path={path} /></div>}
    </div>
  )
}
