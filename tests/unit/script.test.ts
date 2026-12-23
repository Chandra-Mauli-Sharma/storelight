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

it('refuses files that are meant for something else', () => {
  const why = (sql: string) => restoreObjection(sql, 'shop', 'mysql')
  expect(why('USE `shop`')).toBeNull()
  expect(why('CREATE DATABASE /*!32312 IF NOT EXISTS*/ `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */')).toBeNull()
  expect(why('USE other')).toMatch(/for the database other/)
  expect(why('/*!40000 DROP DATABASE IF EXISTS `shop`*/')).toMatch(/deletes the database/)
  expect(why('CREATE TABLE used (a int)')).toBeNull()
  expect(restoreObjection('\\restrict abc', 'x', 'postgres')).toMatch(/psql/)
})
