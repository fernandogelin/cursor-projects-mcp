import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalState } from '../src/local-state.js';
import { Guardrails } from '../src/guardrails.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'cursor-mcp-test-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('local state', () => {
  it('persists the daily count across new instances', async () => {
    const opts = { dailySendCap: 1, maxTextLength: 100, timeZone: 'UTC', allowedProjectIds: new Set(['bc-demo']) };
    expect(await new Guardrails(new LocalState(dir), opts).recordSend()).toBe(1);
    const restarted = new Guardrails(new LocalState(dir), opts);
    expect(await restarted.sentToday()).toBe(1);
    expect(await restarted.capCheck()).toMatch(/cap reached/);
  });

  it('encodes filesystem keys, filters prefixes and expires old values', async () => {
    let now = 1000;
    const state = new LocalState(dir, () => now);
    await state.put('a:../../one', '1', { expirationTtl: 1 });
    await state.put('a:two', '2');
    await state.put('b:three', '3');
    expect(await state.get('a:../../one')).toBe('1');
    const first = await state.list({ prefix: 'a:', limit: 1 });
    expect(first).toMatchObject({ keys: [{ name: 'a:../../one' }], list_complete: false, cursor: 'a:../../one' });
    expect(await state.list({ prefix: 'a:', cursor: first.cursor })).toMatchObject({ keys: [{ name: 'a:two' }], list_complete: true });
    now += 1000;
    expect(await state.get('a:../../one')).toBeNull();
    expect(await state.list({ prefix: 'a:' })).toMatchObject({ keys: [{ name: 'a:two' }], list_complete: true });
  });

  it('fails closed on corrupt entries', async () => {
    const state = new LocalState(dir);
    const file = join(dir, Buffer.from('some-key').toString('hex') + '.json');
    await writeFile(file, '{broken');
    await expect(state.get('some-key')).rejects.toThrow();
  });
});
