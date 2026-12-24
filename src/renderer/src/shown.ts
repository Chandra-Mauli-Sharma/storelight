import { createContext, useContext } from 'react'

/** Whether the tab around a component can be seen. With two tabs side by side, only one of them is active. */
export const Shown = createContext(true)
export const useShown = (): boolean => useContext(Shown)
