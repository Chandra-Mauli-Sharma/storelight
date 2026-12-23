import { useEffect, useRef } from 'react'

/** Remembers the states that edits went through. `base` is what they were made to: when it changes, there is nothing to go back to. */
export function useUndo<T>(state: T, base: unknown, restore: (state: T) => void): { undo: () => boolean; redo: () => boolean } {
  const past = useRef<T[]>([])
  const future = useRef<T[]>([])
  const last = useRef({ state, base })
  const restoring = useRef(false)
  useEffect(() => {
    if (last.current.base !== base) { past.current = []; future.current = [] }
    else if (last.current.state !== state && !restoring.current) {
      past.current.push(last.current.state)
      past.current.splice(0, past.current.length - 200)
      future.current = []
    }
    restoring.current = false
    last.current = { state, base }
  }, [state, base])
  const step = (from: T[], to: T[]): boolean => {
    if (!from.length) return false
    to.push(state)
    restoring.current = true
    restore(from.pop()!)
    return true
  }
  return { undo: () => step(past.current, future.current), redo: () => step(future.current, past.current) }
}
