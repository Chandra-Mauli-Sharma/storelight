import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { Icon } from './icons'

export type MenuItem = { label: string; danger?: boolean; disabled?: boolean; checked?: boolean; run: () => void } | { heading: string } | 'line'
type Action = Extract<MenuItem, { label: string }>
export const isAction = (i: MenuItem): i is Action => i !== 'line' && 'label' in i

/** Longer menus have a field to find an action in. */
const LONG = 12

/** Without headings and lines that have nothing below them, such as after some actions were left out. */
export const tidy = (items: MenuItem[]): MenuItem[] => items.filter((i, n) => {
  if (isAction(i)) return true
  const next = items[n + 1]
  if (!next) return false
  return i === 'line' ? n > 0 && isAction(next) && items.slice(0, n).some(isAction) : isAction(next)
})

/** About how high a menu will be, for one that opens upwards from a button. */
export const heightOf = (items: MenuItem[]): number => 14 + items.reduce((sum, i) => sum + (i === 'line' ? 9 : isAction(i) ? 28 : 27), items.filter(isAction).length > LONG ? 38 : 0)

export function ContextMenu({ x, y, items: all, close }: { x: number; y: number; items: MenuItem[]; close: () => void }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState({ left: x, top: y })
  const [search, setSearch] = useState('')
  const long = all.filter(isAction).length > LONG
  const needle = search.trim().toLowerCase()
  const items = needle ? all.filter((i) => isAction(i) && i.label.toLowerCase().includes(needle)) : tidy(all)
  useLayoutEffect(() => {
    const { width, height } = ref.current!.getBoundingClientRect()
    setAt({ left: Math.max(4, Math.min(x, window.innerWidth - width - 6)), top: Math.max(4, Math.min(y, window.innerHeight - height - 6)) })
  }, [x, y])
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    ref.current?.querySelector<HTMLElement>('input, button:not(:disabled)')?.focus()
    const away = (e: Event): void => { if (!ref.current?.contains(e.target as Node)) close() }
    window.addEventListener('pointerdown', away)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('pointerdown', away)
      window.removeEventListener('blur', close)
      if (ref.current?.contains(document.activeElement)) before?.focus({ preventScroll: true })
    }
  }, [])
  const choose = (i: Action): void => { close(); i.run() }
  return (
    <div className="menu context" ref={ref} style={at}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') close()
        const buttons = [...ref.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
        if (step) {
          e.preventDefault()
          const from = buttons.indexOf(document.activeElement as HTMLButtonElement)
          buttons[from < 0 ? (step > 0 ? 0 : buttons.length - 1) : (from + step + buttons.length) % buttons.length]?.focus()
        } else if (long && e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) ref.current!.querySelector('input')?.focus()
      }}>
      {long && (
        <div className="menu-find"><Icon name="search" size={14} /><input aria-label="Find an action" placeholder="Find an action" value={search} onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => { const first = items.find((i): i is Action => isAction(i) && !i.disabled); if (e.key === 'Enter' && needle && first) { e.preventDefault(); choose(first) } }} /></div>
      )}
      <div role="menu">
        {items.map((i, n) => (i === 'line' ? <hr key={n} /> : !isAction(i) ? <h3 key={n} role="presentation">{i.heading}</h3>
          : <button key={n} role={i.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={i.checked} disabled={i.disabled} data-danger={i.danger ? '' : undefined} onClick={() => choose(i)}>{i.label}</button>))}
        {!items.length && <p className="empty">No such action here.</p>}
      </div>
    </div>
  )
}
