import { expect, it } from 'vitest'
import { rdsRegion, rdsToken } from '../../src/core/aws'

const keys = { id: 'AKIDEXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG' }
const at = { host: 'shop.abc.ap-south-1.rds.amazonaws.com', port: 3306, user: 'app user@x', region: 'ap-south-1', now: new Date('2026-12-26T07:30:00Z') }

/** The parts of a token, as their order has no meaning. */
const parts = (token: string) => token.split(/[?&]/).sort()

it('signs in to Amazon RDS with the same token as the tools of AWS', () => {
  // Both were made with @aws-sdk/rds-signer.
  expect(parts(rdsToken(keys, at))).toEqual(parts('shop.abc.ap-south-1.rds.amazonaws.com:3306/?Action=connect&DBUser=app%20user%40x&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIDEXAMPLE%2F20261226%2Fap-south-1%2Frds-db%2Faws4_request&X-Amz-Date=20261226T073000Z&X-Amz-Expires=900&X-Amz-Signature=a2fb90228ab0d48b202b1491e00975563cc2ca7784d5762e5e8c04681df0c805&X-Amz-SignedHeaders=host'))
  expect(parts(rdsToken({ ...keys, token: 'to/ken+==' }, at))).toEqual(parts('shop.abc.ap-south-1.rds.amazonaws.com:3306/?Action=connect&DBUser=app%20user%40x&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIDEXAMPLE%2F20261226%2Fap-south-1%2Frds-db%2Faws4_request&X-Amz-Date=20261226T073000Z&X-Amz-Expires=900&X-Amz-Security-Token=to%2Fken%2B%3D%3D&X-Amz-Signature=2cc1cb75ae1574d64eecf17237847ed11ae2d6719d0256098973e8fffc408a4a&X-Amz-SignedHeaders=host'))
})

it('reads the region from the name of the server', () => {
  expect(rdsRegion('shop.abc.ap-south-1.rds.amazonaws.com')).toBe('ap-south-1')
  expect(rdsRegion('shop.cluster-ro-abc.us-gov-west-1.rds.amazonaws.com')).toBe('us-gov-west-1')
  expect(rdsRegion('db.example.com')).toBeNull()
})
