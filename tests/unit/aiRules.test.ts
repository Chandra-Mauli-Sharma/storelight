import { expect, it } from 'vitest'
import { inHours, joinHidden, newRule, parseRules, ruleFor, ruleText } from '../../src/shared/aiRules'

const at = (time: string): Date => new Date(`2026-12-28T${time}:00`)
it('takes the rule of a tool before the one for every other tool', () => {
  const rules = [newRule('*'), newRule('Claude Code')]
  expect([ruleFor(rules, 'claude code')?.tool, ruleFor(rules, 'cursor')?.tool, ruleFor([newRule('x')], 'y'), ruleFor(rules, undefined)]).toEqual(['Claude Code', '*', undefined, undefined])
})
it('knows the hours, also past midnight', () => {
  expect(['08:59', '09:00', '17:59', '18:00'].map((t) => inHours({ from: '09:00', until: '18:00' }, at(t)))).toEqual([false, true, true, false])
  expect(['21:59', '23:00', '05:59', '06:00'].map((t) => inHours({ from: '22:00', until: '06:00' }, at(t)))).toEqual([false, true, true, false])
  expect(['17:59', '18:00'].map((t) => inHours({ until: '18:00' }, at(t)))).toEqual([true, false])
  expect(['17:59', '18:00'].map((t) => inHours({ from: '18:00' }, at(t)))).toEqual([false, true])
  expect(inHours({}, at('03:00'))).toBe(true)
})
it('hides what either side hides', () => {
  expect(joinHidden({ tables: ['pay'], columns: ['email'] }, { tables: ['Pay', 'staff'], columns: [], cover: true })).toEqual({ tables: ['Pay', 'staff'], columns: ['email'], cover: true })
  const own = { tables: [], columns: [] }
  expect(joinHidden(own, undefined)).toBe(own)
})
it('says what a rule does', () => {
  expect(ruleText({ tool: 'x', hidden: { tables: ['payroll'], columns: ['salary'] }, connections: ['a', 'gone'], changes: 100, until: '18:00' }, (id) => (id === 'a' ? 'Shop' : undefined))).toBe('Sees only Shop, changes up to 100 rows at once, never sees payroll, salary, works until 18:00')
  expect(ruleText({ ...newRule('x'), blocked: true }, () => undefined)).toBe('May not use Storelight')
  expect(ruleText(newRule('x'), () => undefined)).toBe('No limits of its own')
})
it('keeps only what makes sense of a saved file', () => {
  expect(parseRules([{ tool: ' a ', changes: 0, rows: 9e9, from: '25:00', until: '18:00', readOnly: 'yes' }, { tool: 'A' }, { tool: '' }, null, { tool: '*', blocked: true, connections: ['x', 3] }])).toEqual([
    { tool: 'a', hidden: { tables: [], columns: [] }, changes: 1, rows: 1_000_000, until: '18:00' }, { tool: '*', hidden: { tables: [], columns: [] }, blocked: true, connections: ['x'] },
  ])
  expect(parseRules('no')).toEqual([])
})
