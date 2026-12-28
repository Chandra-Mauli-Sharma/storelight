import { describe, expect, it } from 'vitest'
import { parseProfile } from '../../src/main/validate'
import { athenaOf, athenaSql, athenaType, checkAthena } from '../../src/shared/athena'
import { parseConnectionUrl } from '../../src/shared/url'

describe('Amazon Athena', () => {
  it('shows the types of Hive as those of queries', () => {
    expect(['string', 'INT', 'decimal(10, 2)', 'array<string>', 'map<string,array<int>>', 'struct<name:string,at:timestamp,in:array<struct<n:double>>>', 'varchar(20)', 'array<', 'struct<x', ''].map(athenaType))
      .toEqual(['varchar', 'integer', 'decimal(10,2)', 'array(varchar)', 'map(varchar, array(integer))', 'row(name varchar, at timestamp, in array(row(n double)))', 'varchar(20)', 'array()', 'row()', ''])
  })
  it('writes names in backticks only where that is needed', () => {
    expect(athenaSql('DROP TABLE "shop"."my ""x"""; ')).toBe('DROP TABLE `shop`.`my "x"`')
    expect(athenaSql('SELECT "a" FROM "shop"."b";')).toBe('SELECT "a" FROM "shop"."b"')
    const own = 'CREATE EXTERNAL TABLE a (b int) TBLPROPERTIES ("skip.header.line.count"="1")'
    expect(athenaSql(own)).toBe(own)
  })
  it('checks the settings', () => {
    expect(athenaOf({ engine: 'trino', options: 'schema=tiny' })).toBeNull()
    expect(athenaOf({ engine: 'postgres', options: 'athena=ap-south-1' })).toBeNull()
    for (const [bad, why] of [[{ region: 'x/../' }, 'region'], [{ region: 'ap-south-1', profile: '--x' }, 'profile'], [{ region: 'ap-south-1', output: 'https://x' }, 's3://'], [{ region: 'ap-south-1', workgroup: 'a b' }, 'workgroup']] as const) expect(() => checkAthena(bad)).toThrow(why)
  })
  it('reads the addresses of its drivers', () => {
    expect(parseConnectionUrl('awsathena+rest://AKID:se%2Fcret@athena.us-east-1.amazonaws.com:443/shop?s3_staging_dir=s3%3A%2F%2Fres%2Fx%2F&work_group=team')).toMatchObject({ engine: 'trino', host: 'athena.us-east-1.amazonaws.com', port: 443, user: 'AKID', password: 'se/cret', options: 'athena=us-east-1&workgroup=team&output=s3%3A%2F%2Fres%2Fx%2F&schema=shop' })
    expect(parseConnectionUrl('jdbc:athena://Region=ap-south-1;OutputLocation=s3://res/;Catalog=AwsDataCatalog;Database=shop;')).toMatchObject({ database: 'AwsDataCatalog', user: '', options: 'athena=ap-south-1&output=s3%3A%2F%2Fres%2F&schema=shop' })
    expect(parseConnectionUrl('jdbc:awsathena://AwsRegion=ap-south-1;User=AKID;Password=x=y;S3OutputLocation=s3://res/a')).toMatchObject({ user: 'AKID', password: 'x=y' })
    expect(parseConnectionUrl('jdbc:athena://nothing')).toBeNull()
  })
  it('keeps the address of AWS in step with the region, and always encrypts it', () => {
    const base = { id: '', engine: 'trino', name: '', port: 1, user: '', database: '', environment: 'development', readOnly: false, tls: { mode: 'disable', caPath: '', certPath: '', keyPath: '' }, ssh: { enabled: false, host: '', port: 22, user: '', auth: 'agent', keyPath: '' }, connectTimeoutMs: 5000, statementTimeoutMs: 0 }
    expect(parseProfile({ ...base, host: 'athena.us-east-1.amazonaws.com', options: 'athena=eu-west-1' } as never)).toMatchObject({ host: 'athena.eu-west-1.amazonaws.com', port: 443, name: 'Athena, eu-west-1', tls: { mode: 'verify' } })
    expect(parseProfile({ ...base, host: '127.0.0.1', port: 99, options: 'athena=eu-west-1' } as never)).toMatchObject({ host: '127.0.0.1', port: 99 })
  })
})
