import type { DbErrorInfo, Engine, ResultSet } from './types'

/** Whether functions and procedures can be gone through one line at a time. */
export const canDebug = (engine: Engine): boolean => engine === 'postgres'

/** A function or procedure before it is started. */
export interface DebugRoutine {
  oid: string
  /** What is between its quotes. Lines are counted in this, from 1. */
  source: string
  /** Whether a trigger runs it, so that it cannot be called by itself. */
  trigger: boolean
  /** Why it cannot be gone through, and a statement that may help. */
  problem: { why: string; sql: string } | null
}
export interface DebugStart {
  oid: string
  /** The statement that runs it. */
  call: string
  /** Whether what it changes stays. Otherwise all of it is taken back at the end. */
  keep: boolean
  /** The lines to stop at. */
  lines: number[]
}
export type DebugStep = 'over' | 'into' | 'continue'
export interface DebugFrame { oid: string; name: string; line: number; args: string }
export interface DebugVariable { name: string; type: string; value: string; argument: boolean; constant: boolean; /** Where it is declared, which tells two of one name apart. */ line: number }
/** Where it waits now. */
export interface DebugStop {
  frames: DebugFrame[]
  /** The frame that is looked at. The first is the innermost. */
  frame: number
  source: string
  variables: DebugVariable[]
  /** The lines of this function that it stops at. */
  lines: number[]
  notices: string[]
}
export interface DebugEnd {
  result: ResultSet | null
  error: DbErrorInfo | null
  notices: string[]
  kept: boolean
  /** False when the statement ended and never ran the function. */
  reached: boolean
}
export type DebugAnswer = { at: DebugStop; end?: never } | { end: DebugEnd; at?: never }
