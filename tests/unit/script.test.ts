import { expect, it } from 'vitest'
import { restoreObjection, ScriptReader } from '../../src/shared/script'
import { splitStatements } from '../../src/shared/sql'

const script = `-- a; b
SET NAMES utf8mb4;
INSERT INTO t VALUES ('a;b', 'it''s \\'q\\''), ("DELIMITER x");
DELIMITER ;;
CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1; SET NEW.b = ';'; END;;
DELIMITER $$
CREATE PROCEDURE p() BEGIN SELECT 1; END$$
DELIMITER ;
/*!50003 SET sql_mode = '' */;
SELECT 1`

it('reads the same statements whatever the pieces are', () => {
  const whole = splitStatements(script, 'mysql').map((s) => s.sql)
  expect(whole).toHaveLength(6)
  for (let size = 1; size <= script.length; size++) {
    const reader = new ScriptReader('mysql')
    const out: string[] = []
    for (let i = 0; i < script.length; i += size) out.push(...reader.push(script.slice(i, i + size)))
    expect([...out, ...reader.end()], `pieces of ${size}`).toEqual(whole)
  }
})

it('reads T-SQL in pieces, where GO ends a batch', () => {
  const text = "-- hi\nSET LANGUAGE us_english;\nGO\n\nCREATE PROCEDURE p AS\nBEGIN SELECT 1; SELECT ';' END\nGO\nDECLARE @a int = 1;\nSELECT @a;\nGO\nINSERT INTO [a;b] VALUES (N'x;\ny'), (N'GO');\nGO -- done\nBEGIN SELECT 1; END\nGO\nCREATE INDEX i ON t (a);\nCREATE INDEX j ON t (b);\nGO\n-- End"
  const whole = splitStatements(text, 'mssql').map((s) => s.sql)
  expect(whole).toHaveLength(7)
  for (let size = 1; size <= text.length; size++) {
    const reader = new ScriptReader('mssql')
    const out: string[] = []
    for (let i = 0; i < text.length; i += size) out.push(...reader.push(text.slice(i, i + size)))
    expect([...out, ...reader.end()], `pieces of ${size}`).toEqual(whole)
  }
})

it('refuses files that are meant for something else', () => {
  const why = (sql: string) => restoreObjection(sql, 'shop', 'mysql')
  expect(why('USE `shop`')).toBeNull()
  expect(why('CREATE DATABASE /*!32312 IF NOT EXISTS*/ `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */')).toBeNull()
  expect(why('USE other')).toMatch(/for the database other/)
  expect(why('/*!40000 DROP DATABASE IF EXISTS `shop`*/')).toMatch(/deletes the database/)
  expect(why('CREATE TABLE used (a int)')).toBeNull()
  expect(restoreObjection('/* a */ use [Shop];', 'shop', 'mssql')).toBeNull()
  expect(restoreObjection('USE [a]]b]', 'shop', 'mssql')).toMatch(/database a]b, not shop/)
  expect(restoreObjection('ALTER DATABASE shop SET SINGLE_USER', 'shop', 'mssql')).toMatch(/changes or deletes the database shop/)
  expect(restoreObjection('\\restrict abc', 'x', 'postgres')).toMatch(/psql/)
})
