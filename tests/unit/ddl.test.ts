import { expect, it } from 'vitest'
import { alterTableSql, blankTable, createTableSql, draftProblem, parseMysqlColumn, type TableDraft } from '../../src/shared/ddl'
import { explainSql, planStyle, readPlan } from '../../src/shared/plan'

it('reads every part of a MySQL column that a change has to repeat', () => {
  expect(parseMysqlColumn("varchar(80) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'a b''c' COMMENT 'it''s, \\n(new)'")).toEqual({
    type: 'varchar(80)', nullable: false, default: "'a b''c'", autoIncrement: false, comment: "it's, \n(new)", keep: { charset: ' CHARACTER SET latin1 COLLATE latin1_bin', onUpdate: '', invisible: false },
  })
  expect(parseMysqlColumn('timestamp(3) NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) /*!80023 INVISIBLE */')).toMatchObject({
    type: 'timestamp(3)', nullable: true, default: 'CURRENT_TIMESTAMP(3)', keep: { onUpdate: 'CURRENT_TIMESTAMP(3)', invisible: true },
  })
  expect(parseMysqlColumn('decimal(10,2) unsigned zerofill NOT NULL AUTO_INCREMENT')).toMatchObject({ type: 'decimal(10,2) unsigned zerofill', autoIncrement: true })
  expect(parseMysqlColumn("enum('a b','NOT NULL') DEFAULT NULL")).toMatchObject({ type: "enum('a b','NOT NULL')", default: '' })
  expect(parseMysqlColumn('json NOT NULL DEFAULT (json_array(1, 2))')).toMatchObject({ default: '(json_array(1, 2))' })
  expect(parseMysqlColumn('int GENERATED ALWAYS AS (`a` + 1) STORED').locked).toMatch(/computed/)
  expect(parseMysqlColumn('int DEFAULT NULL CHECK (`a` > 1)').locked).toMatch(/CHECK/)
})

it('does nothing when nothing changed, and only names what did', () => {
  const draft: TableDraft = { ...blankTable('postgres'), name: 't' }
  draft.columns = draft.columns.map((c, i) => ({ ...c, name: c.name || 'note', from: c.name || 'note', id: String(i) }))
  expect(alterTableSql('public', draft, structuredClone(draft), 'postgres')).toEqual([])
  const after = structuredClone(draft)
  after.columns[1] = { ...after.columns[1]!, name: 'remark', nullable: false, default: "''" }
  expect(alterTableSql('public', draft, after, 'postgres')).toEqual([
    'ALTER TABLE "public"."t" RENAME COLUMN "note" TO "remark"',
    `ALTER TABLE "public"."t" ALTER COLUMN "remark" SET DEFAULT ''`,
    'ALTER TABLE "public"."t" ALTER COLUMN "remark" SET NOT NULL',
  ])
})

it('says what a draft still needs', () => {
  const draft = blankTable('mysql')
  expect(draftProblem(draft)).toBe('Give the table a name.')
  draft.name = 't'
  expect(draftProblem(draft)).toBeNull()
  expect(createTableSql('s', draft, 'mysql')[0]).toContain('`id` bigint unsigned NOT NULL AUTO_INCREMENT,\n  PRIMARY KEY (`id`)')
  draft.columns[1]!.name = 'ID'
  expect(draftProblem(draft)).toBe('Two columns are named id.')
})

it('reads the plan tree of MySQL', () => {
  const text = `-> Nested loop inner join  (cost=12.5 rows=10) (actual time=0.1..5.5 rows=10 loops=1)
    -> Filter: (o.total > 5)  (cost=1.25 rows=3) (actual time=0.05..1.5 rows=3 loops=1)
        -> Table scan on o  (cost=1.25 rows=1e+3) (actual time=0.04..1 rows=30000 loops=1)
    -> Single-row index lookup on c using PRIMARY (id=o.customer_id)  (cost=0.25 rows=1) (actual time=0.01..0.02 rows=1 loops=3)
`
  const [root] = readPlan(['EXPLAIN'], [[text]], 'mysql')
  expect(root).toMatchObject({ title: 'Nested loop inner join', ms: 5.5, estimatedRows: 10 })
  expect(root!.children.map((c) => c.title)).toEqual(['Filter', 'Single-row index lookup on c using PRIMARY (id=o.customer_id)'])
  expect(root!.children[0]!.children[0]).toMatchObject({ fullScan: true, estimatedRows: 1000, actualRows: 30000 })
  expect(root!.children[1]).toMatchObject({ actualRows: 3, ms: 0.06 })
})

it('picks the plan format each server knows', () => {
  expect(planStyle('MySQL', '8.0.17')).toBe('table')
  expect(planStyle('MySQL', '8.0.36-log')).toBe('mysql')
  expect(planStyle('MySQL', '5.7.44')).toBe('table')
  expect(explainSql('SELECT 1', 'mariadb', true)).toBe('ANALYZE SELECT 1')
})
