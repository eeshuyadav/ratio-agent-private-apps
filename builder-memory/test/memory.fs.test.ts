import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { FsStorage } from '../src/index.ts';
import { memorySuite } from './suite.ts';

const root = mkdtempSync(join(tmpdir(), 'builder-memory-'));
after(() => rmSync(root, { recursive: true, force: true }));

memorySuite('filesystem', () => new FsStorage(root));
