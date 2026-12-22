import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { S3Storage } from '../src/index.ts';
import { memorySuite } from './suite.ts';

const endpoint = process.env.BUILDER_MEMORY_TEST_S3_ENDPOINT;

if (!endpoint) {
  describe('builder memory on s3', () => {
    test('skipped: set BUILDER_MEMORY_TEST_S3_ENDPOINT to run against a local S3', { skip: true }, () => {});
  });
} else {
  const storage = new S3Storage({
    bucket: `builder-memory-test-${randomBytes(3).toString('hex')}`,
    endpoint,
    region: 'us-east-1',
    accessKeyId: process.env.BUILDER_MEMORY_TEST_S3_ACCESS_KEY ?? 'bmtestkey',
    secretAccessKey: process.env.BUILDER_MEMORY_TEST_S3_SECRET_KEY ?? 'bmtestsecret',
    createBucket: true,
  });
  const leaseSettleMs = Number(process.env.BUILDER_MEMORY_TEST_LEASE_SETTLE_MS ?? 0);
  memorySuite(`s3 (${endpoint}, leaseSettleMs=${leaseSettleMs})`, () => storage, { leaseSettleMs });
}
