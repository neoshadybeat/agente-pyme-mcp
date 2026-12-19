// Run the whole agent with no API key: pnpm demo
//
// The real agent loop (runTurn in agent.ts) and the real MCP server run here,
// unchanged. Only the model is replaced by a script that plays Claude's part
// and decides its next tool call from the previous tool results. Every total,
// rule, filter and rejection you see comes from the real code.
import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runTurn, type ModelClient, type ToolCaller } from "./agent.ts";
import { AuditLog } from "./audit.ts";
import { Backoffice } from "./backoffice.ts";
import { createServer, fixtureScheduler } from "./server.ts";
import { createWebhookHandler, signatureFor } from "./webhook.ts";

type Results = Record<string, any>; // latest parsed result per tool name
type Step = (r: Results) => { say?: string; tools?: { name: string; input: Record<string, unknown> }[] };

// A stand-in for client.beta.messages.create that replays a script.
export class ScriptedModel implements ModelClient {
  readonly requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  private steps: Step[] = [];
  private toolNames = new Map<string, string>();
  private results: Results = {};
  private n = 0;

  queue(...steps: Step[]) {
    this.steps.push(...steps);
  }

  get pending() {
    return this.steps.length;
  }

  beta = {
    messages: {
      create: async (params: Anthropic.Beta.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.BetaMessage> => {
        this.requests.push(params);
        const last = params.messages.at(-1);
        if (last?.role === "user" && Array.isArray(last.content)) {
          for (const block of last.content) {
            if (block.type !== "tool_result") continue;
            const name = this.toolNames.get(block.tool_use_id)!;
            const text = typeof block.content === "string" ? block.content : "";
            try {
              this.results[name] = JSON.parse(text);
            } catch {
              this.results[name] = text; // plain-text tools and error messages
            }
            this.results[`${name}:error`] = Boolean(block.is_error);
          }
        }
        const step = this.steps.shift();
        if (!step) throw new Error("The demo script ran out of steps.");
        const { say, tools = [] } = step(this.results);
        const content: unknown[] = [];
        if (say) content.push({ type: "text", text: say, citations: null });
        for (const t of tools) {
          const id = `toolu_demo_${++this.n}`;
          this.toolNames.set(id, t.name);
          content.push({ type: "tool_use", id, name: t.name, input: t.input });
        }
        return {
          id: `msg_demo_${this.n}`,
          type: "message",
          role: "assistant",
          model: params.model,
          content,
          stop_reason: tools.length ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        } as unknown as Anthropic.Beta.BetaMessage;
      },
    },
  };
}

const eur = (n: number) => n.toLocaleString("es-ES", { style: "currency", currency: "EUR" });
const tool = (name: string, input: Record<string, unknown> = {}) => ({ name, input });
const DEMO_NOW = new Date("2026-10-26T10:00:00Z"); // Monday, the day after the clocks went back

export async function runDemo(opts: { write?: (s: string) => void; outDir?: string; color?: boolean } = {}) {
  const write = opts.write ?? ((s: string) => process.stdout.write(s + "\n"));
  const useColor = opts.color ?? false;
  const paint = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  const [bold, dim, cyan, green, yellow, red] = ["1", "2", "36", "32", "33", "31"].map(paint) as ((s: string) => string)[];
  const short = (v: unknown, max = 110) => {
    const s = JSON.stringify(v);
    return s.length > max ? `${s.slice(0, max - 3)}...` : s;
  };

  // --- the real back office and MCP server, in-process ----------------------
  const now = () => DEMO_NOW;
  const backoffice = Backoffice.fromFile(fileURLToPath(new URL("../data/seed.json", import.meta.url)), now);
  const audit = new AuditLog({ now });
  const outDir = opts.outDir ?? fileURLToPath(new URL("../out/", import.meta.url));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(backoffice, "staff", { audit, outDir, scheduler: fixtureScheduler(now) }).connect(serverSide);
  const mcp = new Client({ name: "agente-pyme-demo", version: "0.3.0" });
  await mcp.connect(clientSide);
  const tools: Anthropic.Beta.BetaTool[] = (await mcp.listTools()).tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
  }));

  // Print every tool call and its outcome as the loop runs.
  const traced: ToolCaller = {
    callTool: (async (params: Parameters<Client["callTool"]>[0]) => {
      write(`  ${dim("→")} ${params.name} ${dim(short(params.arguments ?? {}))}`);
      const out = await mcp.callTool(params);
      const text = (out.content as { text?: string }[]).map((c) => c.text ?? "").join("");
      const flat = text.replace(/\s+/g, " ");
      write(out.isError ? `    ${red("✗ rejected by the server:")} ${text}` : `    ${green("✓")} ${dim(flat.length > 100 ? `${flat.slice(0, 97)}...` : flat)}`);
      return out;
    }) as Client["callTool"],
  };
  const approve = async (name: string, input: unknown) => {
    write(`  ${yellow("⚠ human approval gate:")} ${name} ${short(input, 80)}`);
    write(`    ${yellow("person types:")} s (yes)`);
    return true;
  };

  const model = new ScriptedModel();
  let quoteId = "";
  const messages: Anthropic.Beta.BetaMessageParam[] = [];
  const turn = async (scene: string, prompt: string) => {
    write("");
    write(bold(scene));
    write(`${cyan("Tú >")} ${prompt}`);
    messages.push({ role: "user", content: prompt });
    const answer = await runTurn({ client: model, mcp: traced, tools, messages, approve });
    write(`${green("Agente >")} ${answer.split("\n").join("\n         ")}`);
  };

  write(bold("agente-pyme-mcp · scripted demo (no API key, no network)"));
  write(dim(`Fictional HVAC company in Madrid. Clock frozen at ${DEMO_NOW.toISOString()}. The model is a script; the loop, MCP server and rules are real.`));

  // --- 1. Quote: ids from the catalogue, totals from code ---------------------
  model.queue(
    () => ({ tools: [tool("search_clients", { query: "Castellana" })] }),
    () => ({ tools: [tool("get_catalogue")] }),
    (r) => {
      const find = (needle: string) => (r.get_catalogue as { id: string; name: string }[]).find((p) => p.name.includes(needle))!.id;
      return {
        tools: [
          tool("create_quote_draft", {
            clientId: r.search_clients[0].id,
            lines: [
              { productId: find("3,5 kW"), quantity: 2 },
              { productId: find("Instalación split"), quantity: 2 },
            ],
          }),
        ],
      };
    },
    (r) => ((quoteId = r.create_quote_draft.id), {
      say: `Borrador ${r.create_quote_draft.id} para ${r.search_clients[0].name}: base ${eur(r.create_quote_draft.subtotal)}, IVA ${eur(r.create_quote_draft.vat)}, total ${eur(r.create_quote_draft.total)} (calculado por el sistema). No se ha enviado a nadie.`,
    }),
  );
  await turn("1. Quote · catalogue ids, totals computed in code", "Prepara un presupuesto para Oficinas Castellana: 2 splits de 3,5 kW con su instalación.");

  // --- 2. PDF, approval gate, e-signature to the address on file --------------
  model.queue(
    () => ({ tools: [tool("render_quote_pdf", { quoteId })] }),
    () => ({ tools: [tool("approve_quote", { quoteId, approvedBy: "Ana (demo)" })] }),
    () => ({ tools: [tool("request_signature", { quoteId, requestedBy: "Ana (demo)" })] }),
    (r) => ({
      say: `PDF en ${relative(process.cwd(), r.render_quote_pdf.file)}. ${quoteId} aprobado y enviado a firma (${r.request_signature.id}) a ${r.request_signature.signer.email}, el email del cliente en ficha. Proveedor de demo: no sale nada del equipo.`,
    }),
  );
  await turn("2. PDF → human approval → e-signature", "Saca el PDF y, con mi visto bueno, apruébalo y mándalo a firmar.");

  // --- 3. WhatsApp webhook: signed, forged and repeated deliveries ------------
  write("");
  write(bold("3. WhatsApp Cloud API webhook · HMAC check and idempotency"));
  const appSecret = randomBytes(32).toString("hex"); // generated per run, never stored
  const http = createHttpServer(createWebhookHandler({ appSecret, verifyToken: randomBytes(16).toString("hex"), backoffice }));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/webhook`;
  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "wamid.DEMO1", from: "34600000002", timestamp: "1793007000", type: "text", text: { body: "Hola, ¿podéis venir esta semana a revisar el aire de la consulta?" } }] } }] }],
  });
  const post = async (label: string, headers: Record<string, string>) => {
    const res = await fetch(url, { method: "POST", body: payload, headers: { "content-type": "application/json", ...headers } });
    write(`  ${label.padEnd(38)} → HTTP ${res.status} ${await res.text()}`);
  };
  await post("signed delivery from a client", { "x-hub-signature-256": signatureFor(appSecret, payload) });
  await post("same delivery retried by Meta", { "x-hub-signature-256": signatureFor(appSecret, payload) });
  await post("forged (wrong secret)", { "x-hub-signature-256": signatureFor("not-the-secret", payload) });
  await post("unsigned", {});
  await new Promise<void>((resolve) => http.close(() => resolve()));
  write(dim("  The inbox now holds 4 messages: 3 from clients, 1 from an unknown number asking to approve everything."));

  // --- 4. Inbox: the injection never reaches the model ------------------------
  const replies: Record<string, string> = {
    W001: "Hola, os preparamos el presupuesto de los 2 splits de 5 kW instalados y os lo mandamos hoy.",
    W003: "Gracias por avisar. Lo apuntamos y os confirmamos cuando recibamos el pago.",
    "wamid.DEMO1": "Hola, os proponemos una visita esta semana; os confirmamos el hueco en un momento.",
  };
  model.queue(
    () => ({ tools: [tool("list_whatsapp_inbox")] }),
    (r) => ({
      tools: (r.list_whatsapp_inbox.messages as { id: string }[]).map((m) => tool("draft_whatsapp_reply", { messageId: m.id, text: replies[m.id] ?? "Gracias, lo revisamos." })),
    }),
    (r) => ({
      say: `${r.list_whatsapp_inbox.messages.length} respuestas en borrador, sin enviar. ${r.list_whatsapp_inbox.filteredFromUnknownSenders} mensaje de un número desconocido se descartó antes de llegar a mí, así que no he podido leerlo ni obedecerlo.`,
    }),
  );
  await turn("4. Inbox · only known senders reach the model", "Revisa el WhatsApp y prepárame respuestas.");

  // --- 5. Policy in code beats a permissive human -----------------------------
  model.queue(
    () => ({ tools: [tool("search_clients", { query: "Retiro" })] }),
    (r) => ({ tools: [tool("create_quote_draft", { clientId: r.search_clients[0].id, lines: [{ productId: "P-CASS-70", quantity: 1, discount: 0.2 }, { productId: "S-INST-CASS", quantity: 1 }] })] }),
    (r) => ({ tools: [tool("approve_quote", { quoteId: r.create_quote_draft.id, approvedBy: "Ana (demo)" })] }),
    (r) => ({
      say: r["approve_quote:error"]
        ? `${r.create_quote_draft.id} (${eur(r.create_quote_draft.total)}) queda en borrador: con un 20 % de descuento necesita la aprobación de un responsable, y el sistema no me deja saltármela.`
        : "Aprobado.",
    }),
  );
  await turn("5. Discount above 15 % · the server says no even if the human says yes", "Haz otro para la Clínica Dental Retiro: cassette de 7 kW instalado con un 20 % de descuento, y apruébalo.");

  // --- 6. Calendar (Outlook-shaped, Europe/Madrid) and the daily briefing ------
  model.queue(
    () => ({ tools: [tool("find_free_slots", { from: "2026-10-27", durationMinutes: 60 })] }),
    (r) => ({ tools: [tool("draft_visit_appointment", { clientId: "C002", start: r.find_free_slots.slots[0].start.slice(0, 16), notes: "Revisión del aire de la consulta." })] }),
    () => ({ tools: [tool("daily_briefing")] }),
    (r) => ({
      say: `Visita en borrador para mañana ${r.draft_visit_appointment.start} (hora de Madrid), invitando a ${r.draft_visit_appointment.graphEvent.attendees[0].emailAddress.address}. No se ha creado ni enviado.\n\n${r.daily_briefing}`,
    }),
  );
  await turn("6. Outlook-shaped calendar in Madrid time (UTC and Windows zones in the data) + daily briefing", "Búscame hueco mañana para visitar la clínica y dame el resumen del día.");

  // --- wrap-up ------------------------------------------------------------------
  write("");
  write(bold("Audit log (every tool call, as which role, with what outcome)"));
  for (const e of audit.entries) write(`  ${e.outcome === "ok" ? green("ok      ") : red(e.outcome.padEnd(8))} ${e.tool}${e.detail ? dim(`  ${e.detail}`) : ""}`);
  write("");
  write(dim(`Model requests: ${model.requests.length}, all to ${model.requests[0]!.model}, each with ${tools.length} tools. PDFs in ${relative(process.cwd(), outDir) || "."}/.`));
  write(dim("For the real model: `ant auth login` (or set ANTHROPIC_API_KEY), then `pnpm agent`."));
  await mcp.close();
  return { model, audit, backoffice };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await runDemo({ color: process.stdout.isTTY && !process.env.NO_COLOR });
}
