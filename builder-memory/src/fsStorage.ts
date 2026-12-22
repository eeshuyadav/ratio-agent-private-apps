import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { MemoryError, PreconditionFailed } from './errors.ts';
import { assertRelativePath } from './keys.ts';
import type { MemoryStorage, StoredObject, WriteCondition } from './storage.ts';

const etagOf = (body: string) => `"${createHash('md5').update(body).digest('hex')}"`;

export class FsStorage implements MemoryStorage {
  readonly kind = 'local' as const;
  readonly root: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    assertRelativePath(key);
    const p = resolve(this.root, key);
    if (p !== this.root && !p.startsWith(this.root + sep)) throw new MemoryError('invalid_path', 'key escapes storage root');
    return p;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async get(key: string): Promise<StoredObject | null> {
    const p = this.path(key);
    try {
      const body = await readFile(p, 'utf8');
      return { body, etag: etagOf(body) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async put(key: string, body: string, cond: WriteCondition): Promise<string> {
    const p = this.path(key);
    return this.serial(async () => {
      const current = await this.get(key);
      if ('ifNoneMatch' in cond && current) throw new PreconditionFailed(key);
      if ('ifMatch' in cond && (!current || current.etag !== cond.ifMatch)) throw new PreconditionFailed(key);
      await mkdir(dirname(p), { recursive: true });
      const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(tmp, body, 'utf8');
      await rename(tmp, p);
      return etagOf(body);
    });
  }

  async list(prefix: string, limit = 5000): Promise<string[]> {
    const base = this.path(prefix.replace(/\/$/, ''));
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw e;
      }
      for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (out.length >= limit) return;
        if (ent.isSymbolicLink()) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) await walk(full);
        else if (ent.isFile() && !ent.name.endsWith('.tmp')) out.push(relative(this.root, full).split(sep).join('/'));
      }
    };
    await walk(base);
    return out;
  }
}
