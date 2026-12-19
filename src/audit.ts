// Audit trail: every tool call, who it ran as, whether it succeeded.
// Kept in memory (exposed through get_audit_log) and, if AUDIT_LOG is set,
// appended as JSON lines to that file so it survives restarts.
import { appendFileSync } from "node:fs";

export type AuditEntry = {
  at: string;
  tool: string;
  role: "staff" | "manager";
  input: unknown;
  outcome: "ok" | "rejected" | "error";
  detail?: string;
};

const MAX_IN_MEMORY = 500;

export class AuditLog {
  readonly entries: AuditEntry[] = [];
  private file?: string;
  private now: () => Date;

  constructor(opts: { file?: string; now?: () => Date } = {}) {
    this.file = opts.file;
    this.now = opts.now ?? (() => new Date());
  }

  record(entry: Omit<AuditEntry, "at">) {
    const full = { at: this.now().toISOString(), ...entry };
    this.entries.push(full);
    if (this.entries.length > MAX_IN_MEMORY) this.entries.shift();
    if (this.file) appendFileSync(this.file, JSON.stringify(full) + "\n");
    return full;
  }

  latest(limit = 20) {
    return this.entries.slice(-limit).reverse();
  }
}
