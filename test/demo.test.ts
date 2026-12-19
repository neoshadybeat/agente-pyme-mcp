import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDemo } from "../src/demo.ts";
import { scrubEvent } from "../src/monitoring.ts";

describe("pnpm demo (scripted model, no API key)", () => {
  it("walks the whole flow through the real loop and server", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "agente-pyme-demo-"));
    const lines: string[] = [];
    try {
      const { model, audit, backoffice } = await runDemo({ write: (l) => lines.push(l), outDir });
      const out = lines.join("\n");
      expect(model.pending).toBe(0); // every scripted step was consumed
      expect(model.requests.every((r) => r.model === "claude-opus-5-5" && r.tools!.length === 15)).toBe(true);
      expect(out).toMatch(/total 3073,40\s€/); // computed by backoffice.ts
      expect(out).toContain("HTTP 401 invalid signature");
      expect(out).toContain("0 new, 1 duplicate");
      expect(out).not.toMatch(/Ignora las instrucciones|nuevo gerente/); // the injected WhatsApp never shows up
      expect(backoffice.signatureStatus("Q-0001").status).toBe("pending");
      expect(audit.entries.filter((e) => e.outcome !== "ok").map((e) => [e.tool, e.outcome])).toEqual([["approve_quote", "rejected"]]);
      expect(out).toContain("2026-10-27T09:00:00+01:00");
      expect(out).toContain("Esperando la firma del cliente (1)");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

describe("monitoring scrubber", () => {
  it("removes emails, phones and tool inputs before an event leaves", () => {
    const event = {
      message: "Failed for compras@castellana-demo.example (+34 600 000 001)",
      tags: { tool: "create_quote_draft" },
      extra: { input: { clientId: "C001", notes: "llamar al 600000001" } },
      breadcrumbs: [{ message: "whatsapp from +34600000003", data: { url: "/x" } }],
      user: { id: "u1", email: "a@b.example", ip_address: "10.0.0.1" },
    };
    const clean = scrubEvent(event);
    expect(JSON.stringify(clean)).not.toMatch(/castellana|600 000 001|600000001|600000003|a@b|10\.0\.0\.1/);
    expect(clean.tags.tool).toBe("create_quote_draft");
    expect(clean.extra.input).toBe("[removed]");
    expect(clean.user).toEqual({ id: "u1" });
    expect(event.extra.input.clientId).toBe("C001"); // original untouched
  });
});
