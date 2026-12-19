// WhatsApp Business Cloud API webhook receiver. Run: pnpm webhook
//   WHATSAPP_APP_SECRET   Meta app secret, signs every POST (X-Hub-Signature-256)
//   WHATSAPP_VERIFY_TOKEN token you typed in Meta's dashboard for the GET handshake
//   PORT                  default 3000
//
// Order matters: read the raw bytes, check the HMAC over exactly those bytes,
// and only then parse JSON. A message that passes is stored once (Meta retries
// deliveries) and goes into the same inbox the MCP tools read, where unknown
// senders are still filtered out before the model sees anything.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { Backoffice, type InboundMessage } from "./backoffice.ts";
import { captureError, initMonitoring } from "./monitoring.ts";

const MAX_BODY_BYTES = 1024 * 1024;

export function signatureFor(appSecret: string, rawBody: Buffer | string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}

// Constant-time comparison; different lengths are rejected without comparing.
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function verifySignature(appSecret: string, rawBody: Buffer, header: string | string[] | undefined): boolean {
  if (typeof header !== "string" || !header.startsWith("sha256=")) return false;
  return safeEqual(signatureFor(appSecret, rawBody), header);
}

class TooLarge extends Error {}

async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new TooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

type CloudApiPayload = {
  object?: string;
  entry?: { changes?: { field?: string; value?: { messages?: { id?: string; from?: string; timestamp?: string; type?: string; text?: { body?: string } }[] } }[] }[];
};

// Text messages only; statuses, reactions and media are ignored in this demo.
export function extractMessages(payload: CloudApiPayload): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const m of change.value?.messages ?? []) {
        if (m.type !== "text" || !m.id || !m.from || typeof m.text?.body !== "string") continue;
        const seconds = Number(m.timestamp);
        out.push({
          id: m.id,
          from: m.from.startsWith("+") ? m.from : `+${m.from}`, // Cloud API sends digits only
          receivedAt: Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : new Date().toISOString(),
          text: m.text.body.slice(0, 4000),
        });
      }
    }
  }
  return out;
}

export function createWebhookHandler(opts: { appSecret: string; verifyToken: string; backoffice: Backoffice; log?: (line: string) => void }): RequestListener {
  if (!opts.appSecret || !opts.verifyToken) throw new Error("WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN are required.");
  const log = opts.log ?? (() => {});

  const send = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
    res.end(body);
  };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/webhook") return send(res, 404, "not found");

    try {
      if (req.method === "GET") {
        // Subscription handshake: echo the challenge only if the token matches.
        const ok = url.searchParams.get("hub.mode") === "subscribe" && safeEqual(url.searchParams.get("hub.verify_token") ?? "", opts.verifyToken);
        return ok ? send(res, 200, url.searchParams.get("hub.challenge") ?? "") : send(res, 403, "forbidden");
      }
      if (req.method !== "POST") return send(res, 405, "method not allowed");

      const raw = await readRawBody(req);
      if (!verifySignature(opts.appSecret, raw, req.headers["x-hub-signature-256"])) {
        log("rejected: bad or missing signature");
        return send(res, 401, "invalid signature");
      }
      let payload: CloudApiPayload;
      try {
        payload = JSON.parse(raw.toString("utf8")) as CloudApiPayload;
      } catch {
        return send(res, 400, "invalid json");
      }

      let accepted = 0;
      let duplicates = 0;
      for (const message of extractMessages(payload)) {
        // Idempotent by message id (Meta retries until it gets a 200).
        // In production this is a unique key in the database, not memory.
        if (opts.backoffice.receiveWhatsapp(message)) accepted++;
        else duplicates++;
      }
      log(`accepted ${accepted}, duplicates ${duplicates}`); // never the message text or number
      return send(res, 200, `ok: ${accepted} new, ${duplicates} duplicate`);
    } catch (err) {
      if (err instanceof TooLarge) return send(res, 413, "payload too large");
      captureError(err, "whatsapp_webhook");
      return send(res, 500, "error");
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const appSecret = process.env.WHATSAPP_APP_SECRET ?? "";
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN ?? "";
  if (!appSecret || !verifyToken) {
    console.error("Set WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN (see README). Nothing is hard-coded.");
    process.exit(1);
  }
  await initMonitoring();
  const dataFile = process.env.BACKOFFICE_DATA ?? fileURLToPath(new URL("../data/seed.json", import.meta.url));
  const backoffice = Backoffice.fromFile(dataFile);
  const port = Number(process.env.PORT ?? 3000);
  const handler = createWebhookHandler({ appSecret, verifyToken, backoffice, log: (line) => console.log(`[webhook] ${line}`) });
  createServer((req, res) => void handler(req, res)).listen(port, () => console.log(`WhatsApp webhook listening on :${port}/webhook`));
}
