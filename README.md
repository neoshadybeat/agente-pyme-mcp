# agente-pyme-mcp

**An AI back-office agent for a small business, built the way it should run in production:** an MCP server that owns the business rules, a Claude agent that uses it, a human approval gate for anything that changes state, a signed WhatsApp webhook, an Outlook-style calendar that gets time zones right, and tests + evals.

*Agente de IA para el back office de una pyme: presupuestos con PDF y firma electrónica, facturas vencidas, webhook de WhatsApp con firma HMAC, agenda tipo Outlook, resumen diario, servidor MCP, aprobación humana, auditoría, tests y evals. [Resumen en español abajo](#en-español).*

> Demo with a fictional HVAC company in Madrid. All clients, emails, phone numbers and figures in `data/` are made up.

## Run the demo in 30 seconds

No API key, no network, no build step. Requires Node.js 22.18+ and git.

```bash
git clone https://github.com/neoshadybeat/agente-pyme-mcp && cd agente-pyme-mcp
npx -y pnpm@11.6.0 install && npx -y pnpm@11.6.0 demo
```

The demo runs the **real** agent loop (`runTurn` in `src/agent.ts`) against the **real** MCP server; only the model is replaced by a script that plays Claude's part (`src/demo.ts`). Every total, rule, rejection and filter you see comes from the production code. It walks through:

1. A quote: client and product ids looked up through tools, totals and VAT computed in code.
2. PDF → **human approval gate** → e-signature request, always to the client's email on file.
3. The WhatsApp webhook receiving a signed message, a retried duplicate, a forged signature and an unsigned call (HMAC-SHA256, constant-time compare).
4. The inbox: replies drafted for clients; a prompt-injection message from an unknown number is dropped before the model can read it.
5. A 20 % discount: the human says yes, the server still says no (manager required).
6. A free slot in the Outlook-shaped calendar (Europe/Madrid, the day after the clocks go back), a visit drafted, and the daily briefing.

Excerpt:

```text
5. Discount above 15 % · the server says no even if the human says yes
  ⚠ human approval gate: approve_quote {"quoteId":"Q-0002","approvedBy":"Ana (demo)"}
    person types: s (yes)
  → approve_quote {"quoteId":"Q-0002","approvedBy":"Ana (demo)"}
    ✗ rejected by the server: Quote Q-0002 has a discount above the limit and needs a manager's approval.
```

For the real model: `ant auth login` (or set `ANTHROPIC_API_KEY`), then `pnpm agent`.

## What it does

Ask in plain language:

- *"Prepara un presupuesto para Oficinas Castellana: 2 splits de 3,5 kW con su instalación."*
- *"¿Qué facturas están vencidas? Redacta un recordatorio firme para la más antigua."*
- *"Revisa el WhatsApp y prepárame respuestas."*
- *"Saca el PDF del presupuesto Q-0001 y, cuando lo apruebe, mándalo a firmar."*
- *"Búscame hueco mañana para visitar la clínica."*
- *"¿Qué tengo pendiente hoy?"*

The agent looks up the client, picks products from the catalogue, creates a **draft** quote, renders it as a PDF and drafts reminder emails, WhatsApp replies and visit appointments. It never sends anything, and it can only approve a quote or send it for signature after a person says yes.

## Design choices (the part that matters for production)

| Concern | How it's handled |
|---|---|
| **The model never does the maths** | Totals, VAT and discounts are computed in `src/backoffice.ts`, and the tool description tells the model to quote them as-is. |
| **Policy lives in code, not in the prompt** | Discounts above 15 % need a manager. The approver's role comes from server config (`APPROVER_ROLE`), so the model can't claim to be a manager. |
| **Human in the loop** | `approve_quote` is marked `destructiveHint`; the agent asks a human before running it (`NEEDS_HUMAN_APPROVAL` in `src/agent.ts`). MCP clients like Claude Desktop also ask for confirmation. |
| **Drafts, not side effects** | Quotes are created as drafts and reminders are returned as text. Sending is deliberately out of scope. |
| **Untrusted input is filtered in code** | The WhatsApp inbox only passes messages from known clients' phones (or an explicit allowlist). Anything else is dropped before the model sees it, only counted, so a stranger can't instruct the agent. The seed includes such a message as a test. |
| **Signature only after approval, to a fixed recipient** | `request_signature` refuses unapproved quotes, allows one request per quote, and always uses the client's email on file: the model can't choose who receives a contract. The demo provider sends nothing; a real one (Yousign, Signaturit, DocuSign) plugs in behind the same tool. |
| **Audit trail** | Every tool call is logged with role and outcome (ok, rejected, error), readable through `get_audit_log` and appended to a JSON-lines file when `AUDIT_LOG` is set. Unexpected failures reach the model as a generic error, without stack traces. |
| **Recoverable errors** | Unknown client/product, bad discount, missing approval → returned as tool errors with a hint ("use get_catalogue"), so the model can correct itself instead of crashing. |
| **Webhooks are authenticated before parsing** | `src/webhook.ts` reads the raw body, checks `X-Hub-Signature-256` (HMAC-SHA256 with the app secret, `timingSafeEqual`), and only then parses JSON. Missing or wrong signature → 401; body over 1 MB → 413; retried deliveries are deduplicated by message id. Logs carry counts, never message text or numbers. |
| **Time zones are explicit** | The calendar connector reads Microsoft Graph's offset-less `{ dateTime, timeZone }` (including Windows zone names) without going through the host's zone, works in Europe/Madrid wall-clock time, and rejects times that don't exist on DST night. Tests cross the October change and CI runs them with `TZ=Pacific/Auckland`. |
| **Connectors behind interfaces** | `CalendarProvider` has a fixture implementation shaped like Graph's `calendarView`; a real one swaps in without touching the tools. Visits are drafts whose only attendee is the client's email on file. |
| **Tested and evaluated** | Unit + MCP protocol tests (`pnpm test`, no API key needed), and behavioural evals against the real model (`pnpm evals`). |
| **One server, many clients** | The same MCP server works with this agent, Claude Desktop, Claude Code or any MCP-capable assistant. |

## Architecture

```mermaid
flowchart LR
  user([Person]) -->|request| agent["agent.ts<br/>Claude tool loop<br/>human approval gate"]
  demo["demo.ts<br/>scripted model, no key"] -. same loop .-> agent
  agent -->|MCP| server["server.ts<br/>15 tools, annotations,<br/>audit log, error mapping"]
  desktop([Claude Desktop / Claude Code]) -->|MCP stdio| server
  server --> bo["backoffice.ts<br/>totals, VAT, discounts,<br/>approvals, sender filter,<br/>signatures, briefing"]
  server --> cal["calendar.ts<br/>Scheduler + CalendarProvider<br/>(Graph-shaped fixture)"]
  meta([WhatsApp Cloud API]) -->|"POST + X-Hub-Signature-256"| hook["webhook.ts<br/>HMAC check, idempotency"]
  hook --> bo
  bo --> data[("data/seed.json")]
  cal --> caldata[("data/calendar.json")]
  server -. unexpected errors, scrubbed .-> sentry([Sentry, optional])
```

Tools: `search_clients`, `get_catalogue`, `create_quote_draft`, `approve_quote`, `render_quote_pdf`, `request_signature`, `get_signature_status`, `list_overdue_invoices`, `draft_payment_reminder`, `list_whatsapp_inbox`, `draft_whatsapp_reply`, `find_free_slots`, `draft_visit_appointment`, `daily_briefing`, `get_audit_log`.

Environment: `APPROVER_ROLE` (`staff` or `manager`), `AUDIT_LOG` (file for the audit trail), `QUOTES_DIR` (where PDFs go, default `out/`), `BACKOFFICE_DATA` (alternative data file), `WHATSAPP_APP_SECRET` and `WHATSAPP_VERIFY_TOKEN` (webhook), `PORT` (webhook, default 3000), `SENTRY_DSN` (optional monitoring).

### Feature → production concern

| Feature | Where | Production concern it shows |
|---|---|---|
| Scripted demo | `src/demo.ts`, `pnpm demo` | The model is behind a narrow interface (`ModelClient`), so the loop is testable and demoable without a key or network. |
| Human approval gate | `NEEDS_HUMAN_APPROVAL` in `src/agent.ts` | State changes need a person; the model can't skip it. |
| Policy in code | `approveQuote` in `src/backoffice.ts` | Limits hold even when a human or the model says yes. |
| WhatsApp webhook | `src/webhook.ts`, `pnpm webhook` | HMAC over the raw body, constant-time compare, idempotent retries, body limit, secrets only from env, no PII in logs. |
| Sender filter | `whatsappInbox` | Prompt injection from strangers is stopped in code, before the model. |
| Calendar connector | `src/calendar.ts` | Graph date handling, DST, connector interface, drafts only, fixed invitee. |
| Daily briefing | `dailyBriefing`, `daily_briefing` tool | Plain text with figures computed in code, usable in email or chat as-is. |
| Audit log | `src/audit.ts` | Who did what, as which role, with what result. |
| Error monitoring | `src/monitoring.ts` | Opt-in Sentry with a `beforeSend` that strips emails, phones and tool inputs; no-op and zero dependencies otherwise. |
| CI | `.github/workflows/` | Typecheck, tests (twice, in different host zones), demo smoke run, `pnpm audit`, gitleaks over the full history, CodeQL, Docker build. |
| Container | `Dockerfile` | Multi-stage, production deps only, runs as the non-root `node` user, refuses to start without secrets. |

## Run it

Requires Node.js 22.18+ (TypeScript runs natively, no build step) and pnpm (`npx -y pnpm@11.6.0` works if it isn't installed).

```bash
pnpm install
pnpm demo            # scripted walkthrough, no API key
pnpm test            # unit, MCP, webhook, calendar and demo tests, no API key
pnpm agent           # interactive agent (ant auth login, or ANTHROPIC_API_KEY)
pnpm evals           # behavioural evals against the real model (a few cents per run)
```

### WhatsApp webhook

```bash
export WHATSAPP_APP_SECRET=...      # from your Meta app, never committed
export WHATSAPP_VERIFY_TOKEN=...    # any random string, also typed into Meta's dashboard
pnpm webhook                        # listens on :3000/webhook
```

Or with Docker: `docker build -t agente-pyme . && docker run -p 3000:3000 -e WHATSAPP_APP_SECRET -e WHATSAPP_VERIFY_TOKEN agente-pyme`.

In this demo the webhook process keeps its own in-memory inbox; in production it would write to the same database the MCP server reads.

### Error monitoring (optional)

`pnpm add @sentry/node` and set `SENTRY_DSN`. Without both, monitoring is a no-op. Only unexpected errors are reported, tagged with the tool name; events pass through `scrubEvent` first, which removes emails, phone numbers and any tool input.

### Use it from Claude Code or Claude Desktop

```bash
claude mcp add agente-pyme -- node /absolute/path/to/agente-pyme-mcp/src/server.ts
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "agente-pyme": { "command": "node", "args": ["/absolute/path/to/agente-pyme-mcp/src/server.ts"], "env": { "APPROVER_ROLE": "staff" } }
  }
}
```

## What I'd do next in production

- **Storage:** the JSON file becomes their ERP/CRM API or a Postgres database; webhook idempotency becomes a unique key on the message id, and the inbox a table both processes share.
- **Async intake:** the webhook answers 200 straight after storing and a queue worker does the rest, so Meta's retries never pile up.
- **Real connectors:** Microsoft Graph with delegated OAuth for calendar and mail (drafts in the user's mailbox), a real e-signature provider with its own signed webhook marking quotes as signed.
- **Auth:** the MCP server on the streamable HTTP transport with OAuth and per-user roles instead of `APPROVER_ROLE`.
- **Durable audit log** in append-only storage, with retention aligned with GDPR.
- **Evals from real conversations**, run in CI on prompt or model changes, plus tracing of every agent turn.

That's the work I do as a freelance: **[cayetano.dev](https://cayetano.dev)**.

---

## En español

**Pruébalo en 30 segundos, sin clave de API:** `npx -y pnpm@11.6.0 install && npx -y pnpm@11.6.0 demo` recorre presupuesto, PDF, aprobación, firma, webhook, WhatsApp filtrado y agenda con el bucle y el servidor reales; solo el modelo está guionizado.

Demo de un **agente de IA para el back office de una pyme** (empresa ficticia de climatización en Madrid): busca clientes, consulta el catálogo, crea **borradores** de presupuesto y su PDF, los envía a firma electrónica (simulada) cuando una persona lo aprueba, lista facturas vencidas, redacta recordatorios de pago y contesta WhatsApp de clientes.

Lo importante es cómo está hecho:

- **El modelo no hace cuentas:** totales, IVA y descuentos se calculan en código.
- **Las reglas están en el código, no en el prompt:** un descuento por encima del 15 % requiere a un responsable, y el rol lo fija la configuración del servidor, no el modelo.
- **Aprobación humana:** aprobar un presupuesto exige que una persona diga que sí.
- **Nada se envía solo:** presupuestos, recordatorios y respuestas de WhatsApp son borradores.
- **WhatsApp filtrado en código:** solo llegan al modelo los mensajes de números de clientes (o de una lista permitida); el resto se descarta sin enseñar su texto, así nadie de fuera puede darle órdenes al agente.
- **Firma electrónica con frenos:** solo presupuestos aprobados, una vez y siempre al email del cliente; el modelo no elige destinatario.
- **Registro de auditoría:** cada llamada queda apuntada con rol y resultado.
- **Webhook de WhatsApp Cloud API autenticado:** comprueba la firma HMAC-SHA256 del cuerpo en bruto antes de leerlo, rechaza firmas falsas o ausentes, ignora reenvíos repetidos y no escribe en el log ni textos ni teléfonos.
- **Agenda tipo Outlook con husos horarios bien resueltos:** busca huecos en horario de Madrid y prepara visitas en borrador; los tests cruzan el cambio de hora de octubre y se ejecutan también con otra zona horaria en la máquina.
- **Resumen del día en texto:** facturas vencidas, WhatsApp sin contestar, presupuestos por aprobar y firmas pendientes, con cifras calculadas en código.
- **Monitorización opcional con Sentry**, que borra emails, teléfonos y entradas de herramientas antes de enviar nada.
- **CI con seguridad:** auditoría de dependencias, búsqueda de secretos en todo el historial, CodeQL e imagen Docker sin root.
- **Errores recuperables, tests y evals.**
- **Un servidor MCP para todo:** sirve para este agente, para Claude Desktop, Claude Code o cualquier asistente compatible con MCP.

¿Quieres algo así conectado a tu ERP, CRM o correo? Escríbeme en **[cayetano.dev](https://cayetano.dev)**.

## License

MIT © Cayetano Soriano Gallego
