import { expect, it } from 'vitest'
import { firstJoin, likelyLink, tableName } from '../../src/shared/combine'

const t = (name: string, ...columns: string[]) => ({ name, columns })

it('names a table so that it needs no quotes', () => {
  expect(['Order Items', 'public.users', '2024 sales', 'user:*', '***', 'sqlite_x'].map(tableName)).toEqual(['order_items', 'public_users', 't_2024_sales', 'user', 'data', 'table_x'])
})

it('finds the columns that belong together', () => {
  expect(likelyLink(t('orders', 'id', 'customer_id', 'status'), t('customers', 'id', 'name', 'status'))).toEqual(['customer_id', 'id'])
  expect(likelyLink(t('customers', 'id', 'name'), t('orders', 'id', 'customerId'))).toEqual(['id', 'customerId'])
  expect(likelyLink(t('visits', '_id', 'user'), t('users', '_id', 'email'))).toEqual(['user', '_id'])
  expect(likelyLink(t('visits', 'user_id', 'page'), t('users', 'user_id', 'email'))).toEqual(['user_id', 'user_id'])
  expect(likelyLink(t('leads', 'id', 'name', 'Email'), t('users', 'id', 'name', 'email'))).toEqual(['Email', 'email'])
  expect(likelyLink(t('a', 'id', 'name', 'status'), t('b', 'id', 'name', 'status'))).toBeNull()
})

it('writes a first query', () => {
  expect(firstJoin([t('orders', 'id', 'customer_id'), t('customers', 'id')], 'customers')).toBe('SELECT *\nFROM orders\nJOIN customers ON customers.id = orders.customer_id\nLIMIT 100;\n')
  expect(firstJoin([t('a', 'x'), t('b', 'y')], 'b')).toBe('SELECT *\nFROM b\nLIMIT 100;\n')
})
