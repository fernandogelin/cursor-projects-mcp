import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { KvLike } from './guardrails.js';

interface Entry {
  value: string;
  expiresAt?: number;
}

const encode = (key: string) => Buffer.from(key, 'utf8').toString('hex') + '.json';
const decode = (file: string) => Buffer.from(file.slice(0, -5), 'hex').toString('utf8');
const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

/** A local, persistent KV adapter. Only counters and hashed audit records go here. */
export class LocalState implements KvLike {
  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {}

  private async ensureDir() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  /** Verify the directory can be written before a paid operation is possible. */
  async initialize() {
    await this.ensureDir();
    const probe = join(this.dir, randomUUID() + '.tmp');
    await writeFile(probe, '', { mode: 0o600, flag: 'wx' });
    await rm(probe);
    // Prune expired entries on startup as well as excluding them from reads.
    for (const file of await readdir(this.dir)) {
      if (/^(?:[0-9a-f]{2})+\.json$/.test(file)) await this.get(decode(file));
    }
  }

  async get(key: string): Promise<string | null> {
    let entry: Entry;
    try {
      entry = JSON.parse(await readFile(join(this.dir, encode(key)), 'utf8')) as Entry;
    } catch (err) {
      if (isMissing(err)) return null;
      throw err; // Fail closed rather than silently resetting a corrupt counter.
    }
    if (typeof entry?.value !== 'string' || (entry.expiresAt !== undefined && !Number.isFinite(entry.expiresAt))) {
      throw new Error('Invalid local state entry.');
    }
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.now()) {
      await rm(join(this.dir, encode(key)), { force: true });
      return null;
    }
    return entry.value;
  }

  async put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> {
    await this.ensureDir();
    const temp = join(this.dir, randomUUID() + '.tmp');
    const entry: Entry = { value, expiresAt: opts?.expirationTtl === undefined ? undefined : this.now() + opts.expirationTtl * 1000 };
    try {
      await writeFile(temp, JSON.stringify(entry), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temp, join(this.dir, encode(key)));
    } finally {
      await rm(temp, { force: true });
    }
  }

  async list({ prefix, limit = 1000, cursor }: { prefix: string; limit?: number; cursor?: string }) {
    await this.ensureDir();
    const files = (await readdir(this.dir)).filter((f) => /^(?:[0-9a-f]{2})+\.json$/.test(f));
    const names = files.map(decode).filter((k) => k.startsWith(prefix) && (cursor === undefined || k > cursor)).sort();
    const keys: Array<{ name: string }> = [];
    for (const name of names) {
      if (await this.get(name) !== null) keys.push({ name });
      if (keys.length > limit) break;
    }
    const page = keys.slice(0, limit);
    const complete = keys.length <= limit;
    return { keys: page, list_complete: complete, cursor: complete ? undefined : page.at(-1)?.name };
  }
}
