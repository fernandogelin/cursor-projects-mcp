/** Allowlist, daily cap, length cap and audit log for coordinator and Project chat sends. */

/** The subset of KVNamespace used here, so tests can pass an in-memory map. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  list(opts: { prefix: string; limit?: number; cursor?: string }): Promise<{
    keys: Array<{ name: string }>;
    list_complete: boolean;
    cursor?: string;
  }>;
}

export interface AuditRecord {
  at: string;
  /** Missing denotes a legacy coordinator send. */
  action?: 'send' | 'send_project_chat';
  projectId: string;
  coordinatorAgentId?: string;
  chatId?: string;
  steer: boolean;
  mode?: string;
  textSha256: string;
  textLength: number;
  outcome: 'sent' | 'rejected' | 'error';
  httpStatus?: number;
  code?: string;
  delivery?: string;
  runId?: string;
  userId?: string;
}

const COUNT_PREFIX = 'sends:count:';
const AUDIT_PREFIX = 'audit:';
const TWO_DAYS = 2 * 24 * 60 * 60;
const AUDIT_TTL = 90 * 24 * 60 * 60;
const MAX_TS = 9_999_999_999_999;

/** Calendar day (YYYY-MM-DD) in the cap's time zone, so the cap resets at local midnight. */
export function dayKey(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class Guardrails {
  constructor(
    private readonly kv: KvLike,
    private readonly opts: { dailySendCap: number; maxTextLength: number; timeZone: string; allowedProjectIds: Set<string> },
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Returns a reason string when the send must be refused before calling Cursor. */
  precheck(projectId: string, text: string): string | undefined {
    if (this.opts.allowedProjectIds.size === 0) {
      return 'Sending is disabled: ALLOWED_PROJECT_IDS is empty. Add the Project id to the allowlist secret first.';
    }
    // "*" allows every Project the Cursor key can see; get_project still has to find it.
    if (!this.opts.allowedProjectIds.has('*') && !this.opts.allowedProjectIds.has(projectId)) {
      return `Project ${projectId} is not on the send allowlist (ALLOWED_PROJECT_IDS). Reads still work for it.`;
    }
    if (text.trim().length === 0) return 'The instruction text is empty.';
    if (text.length > this.opts.maxTextLength) {
      return `The instruction is ${text.length} characters; the limit is ${this.opts.maxTextLength}.`;
    }
    return undefined;
  }

  async sentToday(): Promise<number> {
    const raw = await this.kv.get(COUNT_PREFIX + dayKey(this.now(), this.opts.timeZone));
    const n = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(n) ? n : 0;
  }

  /** Reason string when today's cap is used up. */
  async capCheck(): Promise<string | undefined> {
    const used = await this.sentToday();
    if (used >= this.opts.dailySendCap) {
      return `Daily send cap reached (${used}/${this.opts.dailySendCap}). It resets at midnight ${this.opts.timeZone}.`;
    }
    return undefined;
  }

  /**
   * Count one send against today's cap. KV isn't atomic, so two sends in the same instant
   * could both count as one; acceptable for a single user, revisit for multi-user.
   */
  async recordSend(): Promise<number> {
    const key = COUNT_PREFIX + dayKey(this.now(), this.opts.timeZone);
    const next = (await this.sentToday()) + 1;
    await this.kv.put(key, String(next), { expirationTtl: TWO_DAYS });
    return next;
  }

  async audit(record: Omit<AuditRecord, 'at'>): Promise<AuditRecord> {
    const at = this.now();
    const full: AuditRecord = { at: at.toISOString(), ...record };
    // Reverse timestamp so KV's ascending list order returns newest first.
    const key = `${AUDIT_PREFIX}${String(MAX_TS - at.getTime()).padStart(13, '0')}:${crypto.randomUUID().slice(0, 8)}`;
    await this.kv.put(key, JSON.stringify(full), { expirationTtl: AUDIT_TTL });
    return full;
  }

  async listAudit(limit: number): Promise<AuditRecord[]> {
    const { keys } = await this.kv.list({ prefix: AUDIT_PREFIX, limit });
    const values = await Promise.all(keys.map((k) => this.kv.get(k.name)));
    return values.filter((v): v is string => v !== null).map((v) => JSON.parse(v) as AuditRecord);
  }
}
