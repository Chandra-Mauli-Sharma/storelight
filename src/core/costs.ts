import type { Cell, Costs, Engine } from '../shared/types'
import { isClipped } from '../shared/types'
import type { DbSession } from './driver'
import { DbError } from './errors'

export const COST_DAYS = 30
const text = (cell: Cell | undefined): string => (cell === null || cell === undefined ? '' : (isClipped(cell) ? cell.preview : cell).slice(0, 20_000))
const number = (cell: Cell | undefined): number => Number(text(cell)) || 0

/** One answer with a row for each day, each person and each of the dearest queries: kind, name, who, amount, runs. */
export const bigqueryCosts = (region: string, view: 'JOBS' | 'JOBS_BY_USER'): string => `WITH j AS (
  SELECT creation_time, user_email, query, COALESCE(total_bytes_billed, 0) AS b
  FROM \`region-${region.toLowerCase().replace(/[^a-z0-9-]/g, '')}\`.INFORMATION_SCHEMA.${view}
  WHERE creation_time >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${COST_DAYS} DAY) AND job_type = 'QUERY' AND (statement_type IS NULL OR statement_type != 'SCRIPT')
)
SELECT 'day' AS kind, FORMAT_TIMESTAMP('%F', creation_time) AS name, '' AS who, SUM(b) AS amount, COUNT(*) AS runs FROM j GROUP BY name
UNION ALL SELECT 'who', user_email, '', SUM(b), COUNT(*) FROM j GROUP BY user_email
UNION ALL (SELECT 'query', query, STRING_AGG(DISTINCT user_email, ', ' LIMIT 3), SUM(b), COUNT(*) FROM j WHERE b > 0 AND query IS NOT NULL GROUP BY query ORDER BY 4 DESC LIMIT 100)`

/** Warehouses are counted by the hour. What one query took of that is known for the time in which queries ran. */
export const SNOWFLAKE_COSTS = `WITH m AS (
  SELECT TO_CHAR(START_TIME, 'YYYY-MM-DD') AS d, WAREHOUSE_NAME AS w, CREDITS_USED AS c
  FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY WHERE START_TIME >= DATEADD(day, -${COST_DAYS}, CURRENT_TIMESTAMP())
), q AS (
  SELECT a.USER_NAME AS u, a.CREDITS_ATTRIBUTED_COMPUTE AS c, h.QUERY_TEXT AS t
  FROM SNOWFLAKE.ACCOUNT_USAGE.QUERY_ATTRIBUTION_HISTORY a
  LEFT JOIN SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY h ON h.QUERY_ID = a.QUERY_ID AND h.START_TIME >= DATEADD(day, -${COST_DAYS + 1}, CURRENT_TIMESTAMP())
  WHERE a.START_TIME >= DATEADD(day, -${COST_DAYS}, CURRENT_TIMESTAMP())
)
SELECT 'day' AS KIND, d AS NAME, '' AS WHO, SUM(c) AS AMOUNT, 0 AS RUNS FROM m GROUP BY d
UNION ALL SELECT 'place', w, '', SUM(c), 0 FROM m GROUP BY w
UNION ALL SELECT 'who', u, '', SUM(c), COUNT(*) FROM q GROUP BY u
UNION ALL (SELECT 'query', t, LISTAGG(DISTINCT u, ', '), SUM(c), COUNT(*) FROM q WHERE t IS NOT NULL GROUP BY t ORDER BY 4 DESC LIMIT 100)`

const denied = (error: unknown): boolean => /access denied|permission|not authorized|does not exist or not authorized|insufficient privileges|accessDenied/i.test(error instanceof Error ? error.message : String(error))

/** What the queries of the last days cost, by day, by person and by query, as the service counted it itself. */
export async function costs(session: DbSession, engine: Engine, region = ''): Promise<Costs> {
  const ask = async (sql: string): Promise<Cell[][]> => (await session.execute(sql, { maxRows: 2000 }))[0]?.rows ?? []
  let rows: Cell[][]
  let own = false
  if (engine === 'bigquery') {
    const at = region.trim() || 'us'
    try { rows = await ask(bigqueryCosts(at, 'JOBS')) } catch (error) {
      if (!session.alive || !denied(error)) throw error
      // Without the right to see the jobs of everyone, a person still sees their own.
      rows = await ask(bigqueryCosts(at, 'JOBS_BY_USER'))
      own = true
    }
  } else if (engine === 'snowflake') {
    try { rows = await ask(SNOWFLAKE_COSTS) } catch (error) {
      if (!session.alive || !denied(error)) throw error
      return { unit: 'credits', days: [], people: [], places: [], queries: [], total: 0, missing: { message: 'Your role may not read what the account used. An administrator can allow it with the statement below, where the role is yours.', sql: 'GRANT DATABASE ROLE SNOWFLAKE.USAGE_VIEWER TO ROLE my_role;\nGRANT DATABASE ROLE SNOWFLAKE.GOVERNANCE_VIEWER TO ROLE my_role;' } }
    }
  } else throw new DbError('Only BigQuery and Snowflake tell what a query cost.')
  const of = (kind: string): Cell[][] => rows.filter((r) => text(r[0]) === kind)
  const days = of('day').map((r) => ({ day: text(r[1]), amount: number(r[3]) })).sort((a, b) => a.day.localeCompare(b.day))
  return {
    unit: engine === 'bigquery' ? 'bytes' : 'credits',
    days,
    people: of('who').map((r) => ({ name: text(r[1]), amount: number(r[3]), runs: number(r[4]) })).sort((a, b) => b.amount - a.amount),
    places: of('place').map((r) => ({ name: text(r[1]), amount: number(r[3]) })).sort((a, b) => b.amount - a.amount),
    queries: of('query').map((r) => ({ sql: text(r[1]), user: text(r[2]), amount: number(r[3]), runs: number(r[4]) })).sort((a, b) => b.amount - a.amount),
    total: days.reduce((n, d) => n + d.amount, 0),
    ...(own ? { own: true as const } : {}),
  }
}
