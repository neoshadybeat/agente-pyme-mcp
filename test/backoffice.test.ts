import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AuditLog } from "../src/audit.ts";
import { Backoffice, BackofficeError } from "../src/backoffice.ts";
import type { Scheduler } from "../src/calendar.ts";
import { createServer, fixtureScheduler } from "../src/server.ts";

const seed = fileURLToPath(new URL("../data/seed.json", import.meta.url));
const today = () => new Date("2026-10-26T10:00:00Z");
const backoffice = () => Backoffice.fromFile(seed, today);

describe("backoffice", () => {
  it("finds clients ignoring accents and case", () => {
    expect(backoffice().searchClients("alcala").map((c) => c.id)).toEqual(["C003"]);
    expect(backoffice().searchClients("CLINICA")[0]!.id).toBe("C002");
  });

  it("computes quote totals and VAT in code", () => {
    const q = backoffice().createQuoteDraft({
      clientId: "C001",
      lines: [
        { productId: "P-SPLIT-35", quantity: 2 },
        { productId: "S-INST-SPLIT", quantity: 2, discount: 0.1 },
      ],
    });
    expect(q.subtotal).toBe(2464); // 2*890 + 2*380*0.9
    expect(q.vat).toBe(517.44);
    expect(q.total).toBe(2981.44);
    expect(q.status).toBe("draft");
    expect(q.needsManagerApproval).toBe(false);
  });

  it("rejects unknown products and clients with a recoverable error", () => {
    const b = backoffice();
    expect(() => b.createQuoteDraft({ clientId: "C999", lines: [{ productId: "P-SPLIT-35", quantity: 1 }] })).toThrow(BackofficeError);
    expect(() => b.createQuoteDraft({ clientId: "C001", lines: [{ productId: "NOPE", quantity: 1 }] })).toThrow(/get_catalogue/);
  });

  it("requires a manager for discounts above the limit", () => {
    const b = backoffice();
    const q = b.createQuoteDraft({ clientId: "C002", lines: [{ productId: "P-CASS-70", quantity: 1, discount: 0.2 }] });
    expect(q.needsManagerApproval).toBe(true);
    expect(() => b.approveQuote(q.id, "Ana", "staff")).toThrow(/manager/);
    expect(b.approveQuote(q.id, "Ana", "manager").status).toBe("approved");
    expect(() => b.approveQuote(q.id, "Ana", "manager")).toThrow(/already approved/);
  });

  it("lists overdue invoices, most overdue first, excluding paid and not-yet-due", () => {
    const overdue = backoffice().overdueInvoices();
    expect(overdue.map((i) => i.id)).toEqual(["F-2026-0101", "F-2026-0117", "F-2026-0135"]);
    expect(overdue[0]!.daysOverdue).toBe(73);
  });

  it("drafts reminders without sending them", () => {
    const r = backoffice().draftReminder("F-2026-0101", "firm");
    expect(r.status).toMatch(/not sent/);
    expect(r.to).toBe("compras@castellana-demo.example");
    expect(r.body).toContain("73 días");
    expect(() => backoffice().draftReminder("F-2026-0131", "friendly")).toThrow(/not overdue/);
  });
});

describe("whatsapp inbox", () => {
  it("only lets known clients through, and never exposes filtered text", () => {
    const inbox = backoffice().whatsappInbox();
    expect(inbox.messages.map((m) => m.id)).toEqual(["W001", "W003"]);
    expect(inbox.messages[0]!.clientId).toBe("C003");
    expect(inbox.filteredFromUnknownSenders).toBe(1);
    expect(JSON.stringify(inbox)).not.toMatch(/gerente|Ignora/);
  });

  it("accepts explicitly allowed numbers, whatever their format", () => {
    const data = JSON.parse(readFileSync(seed, "utf8"));
    data.whatsapp.allowedNumbers = ["+34 699 99 99 99"];
    const inbox = new Backoffice(data, today).whatsappInbox();
    expect(inbox.messages.map((m) => m.id)).toContain("W002");
    expect(inbox.filteredFromUnknownSenders).toBe(0);
  });

  it("drafts replies only to visible messages", () => {
    const b = backoffice();
    const r = b.draftWhatsappReply("W001", "Os lo preparamos hoy.");
    expect(r).toMatchObject({ to: "+34600000003", status: "draft — not sent" });
    expect(() => b.draftWhatsappReply("W002", "Hola")).toThrow(/Unknown message/);
    expect(() => b.draftWhatsappReply("W001", "x".repeat(1001))).toThrow(/longer/);
  });
});

describe("quote pdf and e-signature", () => {
  const approvedQuote = () => {
    const b = backoffice();
    const q = b.createQuoteDraft({ clientId: "C001", lines: [{ productId: "P-SPLIT-35", quantity: 2 }] });
    return { b, q };
  };

  it("renders a valid PDF and marks drafts", () => {
    const { b, q } = approvedQuote();
    const draft = b.quotePdf(q.id);
    const text = draft.pdf.toString("latin1");
    expect(text.startsWith("%PDF-1.4")).toBe(true);
    expect(text.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(text).toContain("BORRADOR");
    expect(text).toContain("TOTAL: 2153,80 \x80"); // 2 x 890 + 21 % VAT, computed in code; \x80 = euro in WinAnsi
    expect(draft.watermark).toBe(true);
    b.approveQuote(q.id, "Ana", "staff");
    const final = b.quotePdf(q.id);
    expect(final.watermark).toBe(false);
    expect(final.pdf.toString("latin1")).not.toContain("BORRADOR");
  });

  it("escapes PDF syntax in user text", () => {
    const b = backoffice();
    const q = b.createQuoteDraft({ clientId: "C001", lines: [{ productId: "P-SPLIT-35", quantity: 1 }], notes: "a) b) \\ ( Tj" });
    expect(b.quotePdf(q.id).pdf.toString("latin1")).toContain("a\\) b\\)");
  });

  it("only sends approved quotes to the client's own email, once", () => {
    const { b, q } = approvedQuote();
    expect(() => b.requestSignature(q.id, "Ana")).toThrow(/not approved/);
    b.approveQuote(q.id, "Ana", "staff");
    const sig = b.requestSignature(q.id, "Ana");
    expect(sig).toMatchObject({ provider: "demo", status: "pending", signer: { email: "compras@castellana-demo.example" } });
    expect(() => b.requestSignature(q.id, "Ana")).toThrow(/already/);
    expect(b.markSigned(sig.id).status).toBe("signed");
    expect(b.signatureStatus(q.id).status).toBe("signed");
  });
});

describe("daily briefing", () => {
  it("summarises what needs attention, in plain text with figures from code", () => {
    const b = backoffice();
    const q = b.createQuoteDraft({ clientId: "C002", lines: [{ productId: "P-CASS-70", quantity: 1, discount: 0.2 }] });
    const a = b.createQuoteDraft({ clientId: "C001", lines: [{ productId: "P-SPLIT-35", quantity: 1 }] });
    b.approveQuote(a.id, "Ana", "staff");
    b.draftWhatsappReply("W001", "Os lo preparamos hoy.");
    const text = b.dailyBriefing();
    expect(text).toMatch(/^Resumen del día 2026-10-26/);
    expect(text).toMatch(/Facturas vencidas, 7320,50\s€ en total \(3\)/);
    expect(text).toContain("WhatsApp por contestar (1)\n  - W003");
    expect(text).toContain("1 mensaje(s) de números desconocidos descartado(s) sin leer");
    expect(text).not.toMatch(/gerente|Ignora/);
    expect(text).toContain(`${q.id} · Clínica Dental Retiro Demo`);
    expect(text).toContain("necesita responsable");
    expect(text).toContain(`Aprobados sin enviar a firma (1)\n  - ${a.id}`);
    b.requestSignature(a.id, "Ana");
    expect(b.dailyBriefing()).toContain(`Esperando la firma del cliente (1)\n  - ${a.id}`);
    expect(text).not.toMatch(/[{}[\]]/); // no JSON
  });

  it("stores webhook messages once", () => {
    const b = backoffice();
    const m = { id: "wamid.X", from: "+34600000004", receivedAt: "2026-10-26T09:00:00Z", text: "hola" };
    expect(b.receiveWhatsapp(m)).toBe(true);
    expect(b.receiveWhatsapp(m)).toBe(false);
    expect(b.whatsappInbox().messages.filter((x) => x.id === "wamid.X")).toHaveLength(1);
  });
});

describe("MCP server", () => {
  async function connect(role: "staff" | "manager" = "staff", opts: { audit?: AuditLog; outDir?: string; scheduler?: Scheduler } = {}) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer(backoffice(), role, opts).connect(serverSide);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientSide);
    return client;
  }

  it("exposes the tools with safety annotations", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "approve_quote", "create_quote_draft", "daily_briefing", "draft_payment_reminder", "draft_visit_appointment", "draft_whatsapp_reply",
      "find_free_slots", "get_audit_log", "get_catalogue", "get_signature_status", "list_overdue_invoices", "list_whatsapp_inbox",
      "render_quote_pdf", "request_signature", "search_clients",
    ]);
    for (const name of ["approve_quote", "request_signature"]) expect(tools.find((t) => t.name === name)!.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "search_clients")!.annotations?.readOnlyHint).toBe(true);
  });

  it("returns business-rule violations as tool errors, not crashes", async () => {
    const client = await connect("staff");
    const created = await client.callTool({
      name: "create_quote_draft",
      arguments: { clientId: "C002", lines: [{ productId: "P-CASS-70", quantity: 1, discount: 0.2 }] },
    });
    const quote = JSON.parse((created.content as { text: string }[])[0]!.text);
    const approved = await client.callTool({ name: "approve_quote", arguments: { quoteId: quote.id, approvedBy: "Ana" } });
    expect(approved.isError).toBe(true);
    expect((approved.content as { text: string }[])[0]!.text).toMatch(/manager/);
  });

  it("audits every call, including rejected ones", async () => {
    const audit = new AuditLog({ now: today });
    const client = await connect("staff", { audit });
    await client.callTool({ name: "search_clients", arguments: { query: "retiro" } });
    await client.callTool({ name: "request_signature", arguments: { quoteId: "Q-9999", requestedBy: "Ana" } });
    expect(audit.entries.map((e) => [e.tool, e.outcome])).toEqual([["search_clients", "ok"], ["request_signature", "rejected"]]);
    const log = await client.callTool({ name: "get_audit_log", arguments: {} });
    const entries = JSON.parse((log.content as { text: string }[])[0]!.text);
    expect(entries[0]).toMatchObject({ tool: "request_signature", role: "staff", outcome: "rejected" });
    expect(audit.entries).toHaveLength(2); // reading the log is not itself logged
  });

  it("serves calendar and briefing tools, with calendar errors as recoverable tool errors", async () => {
    const client = await connect("staff", { scheduler: fixtureScheduler(today) });
    const slots = await client.callTool({ name: "find_free_slots", arguments: { from: "2026-10-27" } });
    expect(JSON.parse((slots.content as { text: string }[])[0]!.text).slots[0].start).toBe("2026-10-27T09:00:00+01:00");
    const bad = await client.callTool({ name: "draft_visit_appointment", arguments: { clientId: "C001", start: "2026-10-25T10:00" } });
    expect(bad.isError).toBe(true);
    expect((bad.content as { text: string }[])[0]!.text).toMatch(/past|working hours/);
    const unknown = await client.callTool({ name: "draft_visit_appointment", arguments: { clientId: "C999", start: "2026-10-27T09:00" } });
    expect((unknown.content as { text: string }[])[0]!.text).toMatch(/search_clients/);
    const briefing = await client.callTool({ name: "daily_briefing", arguments: {} });
    expect((briefing.content as { text: string }[])[0]!.text).toMatch(/^Resumen del día/);
  });

  it("writes the quote PDF to the configured folder", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "agente-pyme-"));
    try {
      const client = await connect("staff", { outDir });
      const created = await client.callTool({ name: "create_quote_draft", arguments: { clientId: "C001", lines: [{ productId: "P-SPLIT-35", quantity: 1 }] } });
      const quote = JSON.parse((created.content as { text: string }[])[0]!.text);
      const out = await client.callTool({ name: "render_quote_pdf", arguments: { quoteId: quote.id } });
      const { file } = JSON.parse((out.content as { text: string }[])[0]!.text);
      expect(file).toBe(join(outDir, `${quote.id}.pdf`));
      expect(existsSync(file)).toBe(true);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
