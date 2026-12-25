import type { AiLimits } from './types'

export const NO_LIMITS: AiLimits = { rows: 1000, seconds: 30, off: [] }
export const limitsAnything = (l: AiLimits | undefined): boolean => l !== undefined && (l.rows < NO_LIMITS.rows || l.seconds < NO_LIMITS.seconds || l.off.length > 0)

/** What can be turned off. The tools that show tables and columns are always there, because the others need them. */
export const TOOLS_TO_CHOOSE: { label: string; names: string[] }[] = [
  { label: 'Run queries that read', names: ['run_query'] },
  { label: 'Look for a value in every table', names: ['find_value'] },
  { label: 'Sum up what a column holds', names: ['summarize_column'] },
  { label: 'Read your saved queries', names: ['saved_queries'] },
  { label: 'Create dashboards and notebooks', names: ['create_dashboard', 'create_notebook'] },
  { label: 'Open queries in the app', names: ['open_query_in_app'] },
  { label: 'Ask to change data', names: ['execute_statement', 'execute_together'] },
]
