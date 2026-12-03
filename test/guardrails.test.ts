import { describe, expect, it } from 'vitest';
import { parseAllowlist } from '../src/env.js';
import { dayKey, Guardrails } from '../src/guardrails.js';
import { MemoryKv } from './helpers.js';

const opts = { dailySendCap: 2, maxTextLength: 10, timeZone: 'America/Los_Angeles', allowedProjectIds: new Set(['bc-1']) };

describe('guardrails', () => {
  it('resets the day at midnight Pacific, not UTC', () => {
    // 07:30 UTC on Dec 4 is still Dec 3 in Los Angeles (UTC-8).
    expect(dayKey(new Date('2026-12-04T07:30:00Z'), 'America/Los_Angeles')).toBe('2026-12-03');
    expect(dayKey(new Date('2026-12-04T08:30:00Z'), 'America/Los_Angeles')).toBe('2026-12-04');
  });

  it('refuses Projects off the allowlist, empty allowlists, empty and long text', () => {
    const g = new Guardrails(new MemoryKv(), opts);
    expect(g.precheck('bc-1', 'ok')).toBeUndefined();
    expect(g.precheck('bc-2', 'ok')).toMatch(/not on the send allowlist/);
    expect(g.precheck('bc-1', '   ')).toMatch(/empty/);
    expect(g.precheck('bc-1', 'x'.repeat(11))).toMatch(/limit is 10/);
    expect(new Guardrails(new MemoryKv(), { ...opts, allowedProjectIds: new Set() }).precheck('bc-1', 'ok')).toMatch(/disabled/);
  });

  it('allows any Project when the allowlist is *, but keeps the text checks', () => {
    const g = new Guardrails(new MemoryKv(), { ...opts, allowedProjectIds: parseAllowlist('*') });
    expect(g.precheck('bc-anything', 'ok')).toBeUndefined();
    expect(g.precheck('bc-anything', '  ')).toMatch(/empty/);
    expect(g.precheck('bc-anything', 'x'.repeat(11))).toMatch(/limit is 10/);
  });

  it('enforces the daily cap and starts over the next day', async () => {
    let now = new Date('2026-12-03T20:00:00Z');
    const g = new Guardrails(new MemoryKv(), opts, () => now);
    expect(await g.capCheck()).toBeUndefined();
    await g.recordSend();
    await g.recordSend();
    expect(await g.capCheck()).toMatch(/Daily send cap reached \(2\/2\)/);
    now = new Date('2026-12-04T09:00:00Z'); // Dec 4, 1 AM Pacific
    expect(await g.capCheck()).toBeUndefined();
  });

  it('lists audit entries newest first', async () => {
    let t = 0;
    const g = new Guardrails(new MemoryKv(), opts, () => new Date(1_800_000_000_000 + t++ * 1000));
    for (const id of ['a', 'b', 'c']) {
      await g.audit({ projectId: id, steer: false, textSha256: 'h', textLength: 1, outcome: 'sent' });
    }
    expect((await g.listAudit(2)).map((r) => r.projectId)).toEqual(['c', 'b']);
  });

  it('parses the allowlist from commas, spaces or newlines', () => {
    expect([...parseAllowlist(' bc-1, bc-2\nbc-3 ')]).toEqual(['bc-1', 'bc-2', 'bc-3']);
    expect(parseAllowlist(undefined).size).toBe(0);
  });
});
