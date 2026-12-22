import { join } from 'node:path';

const root = new URL('../../', import.meta.url).pathname;

export const memoryCfg = {
  store: (process.env.BUILDER_MEMORY_STORE ?? process.env.CODE_STORE ?? 'local') as 'local' | 's3',
  localDir: process.env.BUILDER_MEMORY_DIR ?? join(process.env.DATA_DIR ?? join(root, 'data'), 'builder-memory'),
  s3Endpoint: process.env.S3_ENDPOINT,
  s3Region: process.env.S3_REGION ?? 'us-east-1',
  s3Bucket: process.env.BUILDER_MEMORY_BUCKET ?? process.env.S3_BUCKET ?? 'ratio-code-bundles',
  s3AccessKey: process.env.S3_ACCESS_KEY,
  s3SecretKey: process.env.S3_SECRET_KEY,
};
