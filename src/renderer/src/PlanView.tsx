import type { ReactElement } from 'react'
import type { PlanNode } from '../../shared/plan'
import { formatCount, formatDuration } from './actions'
import { Icon } from './icons'

interface Step { node: PlanNode; depth: number; own: number }

const LARGE = 10_000

/** A query plan as a tree, with the steps that cost the most easy to find. */
export function PlanView({ plan, measured, canMeasure, measure, onAsk, onFaster }: { plan: PlanNode[]; measured: boolean; canMeasure: boolean; measure: () => void; onAsk: () => void; onFaster?: (() => void) | undefined }): ReactElement {
  const timed = plan.some((n) => n.ms !== null)
  const weight = (n: PlanNode): number => (timed ? n.ms : n.cost) ?? 0
  const steps: Step[] = []
  const walk = (node: PlanNode, depth: number): void => {
    steps.push({ node, depth, own: Math.max(0, weight(node) - node.children.reduce((sum, c) => sum + weight(c), 0)) })
    for (const child of node.children) walk(child, depth + 1)
  }
  for (const node of plan) walk(node, 0)
  const total = steps.reduce((sum, s) => sum + s.own, 0)
  const counted = steps.some((s) => s.node.estimatedRows !== null)
  const top = total > 0 ? steps.reduce((a, b) => (b.own > a.own ? b : a)) : null

  return (
    <>
      <div className="plan">
        <table>
          <thead><tr><th>Step</th>{total > 0 && <th>{timed ? 'Share of time' : 'Share of cost'}</th>}{counted && <th className="num">Expected rows</th>}{measured && <th className="num">Actual rows</th>}{timed && <th className="num">Time</th>}</tr></thead>
          <tbody>
            {steps.map(({ node, depth, own }, i) => {
              const share = total > 0 ? own / total : 0
              const rows = node.actualRows ?? node.estimatedRows ?? 0
              const guess = node.estimatedRows
              const off = node.actualRows !== null && guess !== null ? Math.max(node.actualRows, 1) / Math.max(guess, 1) : 1
              return (
                <tr key={i} data-top={top?.node === node && share > 0.3 ? '' : undefined}>
                  <td style={{ paddingLeft: 14 + depth * 20 }}>
                    <strong>{node.title}</strong>
                    {node.detail && <div className="mono muted">{node.detail}</div>}
                    {node.fullScan && (!counted || rows >= LARGE) && <div className="warn">Reads the whole table. {node.advice ?? 'If it is large, an index on the filtered column may help.'}</div>}
                    {(off >= 10 || off <= 0.1) && Math.max(node.actualRows ?? 0, guess ?? 0) >= 1000 && <div className="warn">The server expected {formatCount(Math.round(guess ?? 0))} rows. Its statistics may be out of date.</div>}
                  </td>
                  {total > 0 && <td><span className="share"><i style={{ width: `${Math.round(share * 100)}%` }} /><span>{Math.round(share * 100)}%</span></span></td>}
                  {counted && <td className="num">{node.estimatedRows === null ? '' : formatCount(Math.round(node.estimatedRows))}</td>}
                  {measured && <td className="num">{node.actualRows === null ? '' : formatCount(Math.round(node.actualRows))}</td>}
                  {timed && <td className="num">{node.ms === null ? '' : node.ms < 1 ? `${node.ms.toFixed(2)} ms` : formatDuration(node.ms)}</td>}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div className="statusbar">
        <span className="muted">{measured ? 'Measured by running the query' : 'Estimated by the server. The query was not run.'}</span>
        <span className="grow" />
        <button className="quiet" onClick={onAsk}><Icon name="spark" />Explain with AI</button>
        {onFaster && <button className="quiet" onClick={onFaster}><Icon name="spark" />Make it faster with AI</button>}
        {!measured && canMeasure && <button className="quiet" onClick={measure}>Run it and measure</button>}
      </div>
    </>
  )
}
