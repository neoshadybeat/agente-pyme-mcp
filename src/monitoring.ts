// Optional error monitoring. With SENTRY_DSN set (and `pnpm add @sentry/node`),
// unexpected tool failures go to Sentry; otherwise everything here is a no-op,
// so the demo stays dependency-free. Events are scrubbed before they leave the
// machine: no emails, phone numbers or tool inputs (which carry client data).

type SentryLike = {
  init(options: Record<string, unknown>): void;
  captureException(err: unknown, hint?: Record<string, unknown>): void;
};

let sentry: SentryLike | undefined;

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
// International or Spanish-style numbers: 9+ digits, optional +, spaces or dashes.
const PHONE = /\+?\d[\d\s-]{7,}\d/g;
// Keys whose values are client data or model input: dropped, not just masked.
const DROP_KEYS = new Set(["input", "arguments", "text", "body", "data", "cookies", "headers"]);

export function scrubString(s: string): string {
  return s.replace(EMAIL, "[email]").replace(PHONE, "[phone]");
}

/** Deep copy of a Sentry event with personal data removed. Used as beforeSend. */
export function scrubEvent<T>(value: T): T {
  if (typeof value === "string") return scrubString(value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubEvent(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (DROP_KEYS.has(key)) out[key] = "[removed]";
      else if (key === "user") out[key] = { id: (v as { id?: unknown } | null)?.id }; // keep a pseudonymous id at most
      else out[key] = scrubEvent(v);
    }
    return out as T;
  }
  return value;
}

export async function initMonitoring(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!env.SENTRY_DSN) return false;
  const name = "@sentry/node"; // not a dependency: only loaded when configured
  try {
    sentry = (await import(name)) as SentryLike;
  } catch {
    process.stderr.write("SENTRY_DSN is set but @sentry/node is not installed (pnpm add @sentry/node). Monitoring is off.\n");
    return false;
  }
  sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? "development",
    sendDefaultPii: false,
    beforeSend: (event: unknown) => scrubEvent(event),
    beforeBreadcrumb: (crumb: unknown) => scrubEvent(crumb),
  });
  return true;
}

/** Report an unexpected error. Only the tool name is attached, never its input. */
export function captureError(err: unknown, tool?: string) {
  sentry?.captureException(err, tool ? { tags: { tool } } : undefined);
}
