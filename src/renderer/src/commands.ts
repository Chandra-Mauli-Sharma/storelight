import { useEffect, useRef } from 'react'
import type { MenuCommand } from '../../shared/api'

const listeners = new Set<(command: MenuCommand) => void>()
export const sendCommand = (command: MenuCommand): void => { for (const l of [...listeners]) l(command) }

/** Handles menu commands and shortcuts while `active`. */
export function useCommands(handlers: Partial<Record<MenuCommand, () => void>>, active = true): void {
  const latest = useRef(handlers)
  latest.current = handlers
  useEffect(() => {
    if (!active) return
    const listener = (command: MenuCommand): void => latest.current[command]?.()
    listeners.add(listener)
    return () => void listeners.delete(listener)
  }, [active])
}
