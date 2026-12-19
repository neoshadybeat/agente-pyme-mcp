# agente-pyme-mcp

**An AI back-office agent for a small business, built the way it should run in production:** an MCP server that owns the business rules, a Claude agent that uses it, a human approval gate for anything that changes state, and tests + evals.

*Agente de IA para el back office de una pyme: presupuestos con PDF y firma electrónica, facturas vencidas, recordatorios de pago y bandeja de WhatsApp filtrada, con servidor MCP, aprobación humana, registro de auditoría, tests y evals. [Resumen en español abajo](#en-español).*

> Demo with a fictional HVAC company in Madrid. All clients, emails and figures in `data/seed.json` are made up.

## What it does

Ask in plain language:

- *"Prepara un presupuesto para Oficinas Castellana: 2 splits de 3,5 kW con su instalación."*
- *"¿Qué facturas están vencidas? Redacta un recordatorio firme para la más antigua."*
- *"Revisa el WhatsApp y prepárame respuestas."*
- *"Saca el PDF del presupuesto Q-0001 y, cuando lo apruebe, mándalo a firmar."*

The agent looks up the client, picks products from the catalogue, creates a **draft** quote, renders it as a PDF and drafts reminder emails and WhatsApp replies. It never sends anything, and it can only approve a quote or send it for signature after a person says yes.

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
| **Tested and evaluated** | Unit + MCP protocol tests (`pnpm test`, no API key needed), and behavioural evals against the real model (`pnpm evals`). |
| **One server, many clients** | The same MCP server works with this agent, Claude Desktop, Claude Code or any MCP-capable assistant. |

## Architecture

```
 you ──► agent.ts (Claude, tool loop, human approval gate)
              │  MCP over stdio
              ▼
          server.ts (12 tools, safety annotations, audit log)
              │
              ▼
          backoffice.ts (rules: totals, VAT, discounts, approvals, sender filter, signatures)
              │
              ▼
          data/seed.json (fictional company)
```

Tools: `search_clients`, `get_catalogue`, `create_quote_draft`, `approve_quote`, `render_quote_pdf`, `request_signature`, `get_signature_status`, `list_overdue_invoices`, `draft_payment_reminder`, `list_whatsapp_inbox`, `draft_whatsapp_reply`, `get_audit_log`.

Environment: `APPROVER_ROLE` (`staff` or `manager`), `AUDIT_LOG` (file for the audit trail), `QUOTES_DIR` (where PDFs go, default `out/`), `BACKOFFICE_DATA` (alternative data file).

## Run it

Requires Node.js 22.18+ (TypeScript runs natively, no build step) and pnpm.

```bash
pnpm install
pnpm test            # unit + MCP tests, no API key needed
pnpm agent           # interactive agent (needs Claude API credentials: ANTHROPIC_API_KEY or `ant auth login`)
pnpm evals           # behavioural evals against the real model (a few cents per run)
```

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

## Taking it to a real company

What changes in a client project: the JSON file becomes their ERP/CRM API or database, the WhatsApp inbox becomes the WhatsApp Business Cloud API (with the same sender filter on the webhook), the demo signer becomes a real e-signature provider, the MCP server moves to an HTTP transport with OAuth and per-user permissions, the audit log goes to durable storage, and the evals grow from real conversations. That's the work I do as a freelance: **[cayetano.dev](https://cayetano.dev)**.

---

## En español

Demo de un **agente de IA para el back office de una pyme** (empresa ficticia de climatización en Madrid): busca clientes, consulta el catálogo, crea **borradores** de presupuesto y su PDF, los envía a firma electrónica (simulada) cuando una persona lo aprueba, lista facturas vencidas, redacta recordatorios de pago y contesta WhatsApp de clientes.

Lo importante es cómo está hecho:

- **El modelo no hace cuentas:** totales, IVA y descuentos se calculan en código.
- **Las reglas están en el código, no en el prompt:** un descuento por encima del 15 % requiere a un responsable, y el rol lo fija la configuración del servidor, no el modelo.
- **Aprobación humana:** aprobar un presupuesto exige que una persona diga que sí.
- **Nada se envía solo:** presupuestos, recordatorios y respuestas de WhatsApp son borradores.
- **WhatsApp filtrado en código:** solo llegan al modelo los mensajes de números de clientes (o de una lista permitida); el resto se descarta sin enseñar su texto, así nadie de fuera puede darle órdenes al agente.
- **Firma electrónica con frenos:** solo presupuestos aprobados, una vez y siempre al email del cliente; el modelo no elige destinatario.
- **Registro de auditoría:** cada llamada queda apuntada con rol y resultado.
- **Errores recuperables, tests y evals.**
- **Un servidor MCP para todo:** sirve para este agente, para Claude Desktop, Claude Code o cualquier asistente compatible con MCP.

¿Quieres algo así conectado a tu ERP, CRM o correo? Escríbeme en **[cayetano.dev](https://cayetano.dev)**.

## License

MIT © Cayetano Soriano Gallego
