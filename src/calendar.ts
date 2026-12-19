// Calendar connector, modelled on Microsoft Graph (Outlook). The provider is an
// interface: the fixture below reads a JSON file, a production one would call
// GET /me/calendarView with the user's delegated token. Visits are drafted,
// never sent: a person creates the real event after reviewing it.
//
// Time zones are the trap here. Graph returns `{ dateTime, timeZone }` with a
// dateTime that has no offset ("2026-10-26T08:00:00.0000000"). `new Date()` on
// that string uses the *server's* zone, which is UTC in a container and
// Europe/Madrid on a laptop, so the same code books visits an hour off for half
// the year. Everything below converts explicitly, and the tests cross the
// October daylight-saving change.

export type GraphDateTime = { dateTime: string; timeZone: string };
export type GraphEvent = {
  id: string;
  subject: string;
  start: GraphDateTime;
  end: GraphDateTime;
  showAs?: "free" | "tentative" | "busy" | "oof" | "workingElsewhere" | "unknown";
  isCancelled?: boolean;
};

export interface CalendarProvider {
  /** Events overlapping [startUtc, endUtc), like Graph's calendarView. */
  calendarView(startUtc: Date, endUtc: Date): Promise<GraphEvent[]>;
}

export class CalendarError extends Error {}

// Graph can also answer with Windows zone names.
const WINDOWS_ZONES: Record<string, string> = { "Romance Standard Time": "Europe/Madrid", "GMT Standard Time": "Europe/London", UTC: "UTC" };
const ianaZone = (tz: string) => WINDOWS_ZONES[tz] ?? tz;

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const pad = (n: number) => String(n).padStart(2, "0");

function partsIn(tz: string, date: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

/** Minutes the zone is ahead of UTC at that instant (+60 in Madrid in winter, +120 in summer). */
export function offsetMinutes(tz: string, date: Date): number {
  const p = partsIn(tz, date);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

/** "YYYY-MM-DDTHH:mm" wall-clock time in `tz`. */
export function formatLocal(date: Date, tz: string): string {
  const p = partsIn(tz, date);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

/** ISO 8601 with the zone's offset at that instant, e.g. 2026-10-26T09:00:00+01:00. */
export function isoWithOffset(date: Date, tz: string): string {
  const off = offsetMinutes(tz, date);
  const sign = off < 0 ? "-" : "+";
  return `${formatLocal(date, tz)}:00${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

/** Wall-clock time in `tz` to the real instant. Rejects times skipped by a DST change. */
export function zonedToUtc(local: string, tz: string): Date {
  const m = LOCAL_RE.exec(local);
  if (!m) throw new CalendarError(`Invalid local time "${local}", expected YYYY-MM-DDTHH:mm.`);
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number) as [number, number, number, number, number, number];
  const naive = Date.UTC(y, mo - 1, d, h, mi, s);
  // Two passes: the offset depends on the instant we are trying to find.
  const first = naive - offsetMinutes(tz, new Date(naive)) * 60_000;
  const utc = new Date(naive - offsetMinutes(tz, new Date(first)) * 60_000);
  if (formatLocal(utc, tz) !== `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`) {
    throw new CalendarError(`${local} does not exist in ${tz} (clocks jump forward that night).`);
  }
  return utc;
}

/** A Graph dateTimeTimeZone to the real instant, never through the host's zone. */
export function graphToUtc(value: GraphDateTime): Date {
  const tz = ianaZone(value.timeZone);
  const local = value.dateTime.slice(0, 19);
  if (tz === "UTC") return new Date(`${local}Z`);
  return zonedToUtc(local, tz);
}

export class FixtureCalendar implements CalendarProvider {
  private events: GraphEvent[];
  constructor(events: GraphEvent[]) {
    this.events = events;
  }
  async calendarView(startUtc: Date, endUtc: Date) {
    return this.events.filter((e) => graphToUtc(e.start) < endUtc && graphToUtc(e.end) > startUtc);
  }
}

export type WorkingHours = { timeZone: string; weekdays: number[]; blocks: [string, string][] };
export const MADRID_HOURS: WorkingHours = {
  timeZone: "Europe/Madrid",
  weekdays: [1, 2, 3, 4, 5], // Monday to Friday
  blocks: [["09:00", "14:00"], ["16:00", "19:00"]],
};

type Slot = { start: string; end: string; startUtc: string };
type Visitee = { id: string; name: string; email: string; city: string };
const STEP_MINUTES = 30;

const addDays = (date: string, days: number) => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

export class Scheduler {
  private provider: CalendarProvider;
  private hours: WorkingHours;
  private now: () => Date;
  // Drafted visits count as busy, so two drafts never overlap.
  private drafts: { startUtc: Date; endUtc: Date }[] = [];

  constructor(provider: CalendarProvider, opts: { hours?: WorkingHours; now?: () => Date } = {}) {
    this.provider = provider;
    this.hours = opts.hours ?? MADRID_HOURS;
    this.now = opts.now ?? (() => new Date());
  }

  get timeZone() {
    return this.hours.timeZone;
  }

  private async busy(from: Date, to: Date) {
    const events = await this.provider.calendarView(from, to);
    return [
      ...events.filter((e) => !e.isCancelled && e.showAs !== "free").map((e) => ({ startUtc: graphToUtc(e.start), endUtc: graphToUtc(e.end) })),
      ...this.drafts,
    ];
  }

  async freeSlots(input: { from: string; days?: number; durationMinutes?: number; limit?: number }): Promise<{ timeZone: string; slots: Slot[] }> {
    const tz = this.hours.timeZone;
    const days = input.days ?? 1;
    const duration = input.durationMinutes ?? 60;
    const limit = input.limit ?? 10;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.from)) throw new CalendarError(`Invalid date "${input.from}", expected YYYY-MM-DD.`);
    const busy = await this.busy(zonedToUtc(`${input.from}T00:00`, tz), zonedToUtc(`${addDays(input.from, days)}T00:00`, tz));
    const now = this.now().getTime();
    const slots: Slot[] = [];

    for (let i = 0; i < days && slots.length < limit; i++) {
      const date = addDays(input.from, i);
      if (!this.hours.weekdays.includes(weekday(date))) continue;
      for (const [open, close] of this.hours.blocks) {
        const blockEnd = zonedToUtc(`${date}T${close}`, tz).getTime();
        for (let t = zonedToUtc(`${date}T${open}`, tz).getTime(); t + duration * 60_000 <= blockEnd && slots.length < limit; t += STEP_MINUTES * 60_000) {
          const end = t + duration * 60_000;
          if (t < now) continue;
          if (busy.some((b) => b.startUtc.getTime() < end && b.endUtc.getTime() > t)) continue;
          slots.push({ start: isoWithOffset(new Date(t), tz), end: isoWithOffset(new Date(end), tz), startUtc: new Date(t).toISOString() });
        }
      }
    }
    return { timeZone: tz, slots };
  }

  // The attendee is always the client's email on file: the model cannot invite anyone else.
  async draftVisit(client: Visitee, input: { start: string; durationMinutes?: number; notes?: string }) {
    const tz = this.hours.timeZone;
    const duration = input.durationMinutes ?? 60;
    const startUtc = zonedToUtc(input.start, tz);
    const endUtc = new Date(startUtc.getTime() + duration * 60_000);
    if (startUtc.getTime() < this.now().getTime()) throw new CalendarError("That time is in the past. Use find_free_slots.");
    const date = input.start.slice(0, 10);
    const inHours =
      this.hours.weekdays.includes(weekday(date)) &&
      this.hours.blocks.some(([open, close]) => startUtc >= zonedToUtc(`${date}T${open}`, tz) && endUtc <= zonedToUtc(`${date}T${close}`, tz));
    if (!inHours) throw new CalendarError("Outside working hours (Mon-Fri 09:00-14:00 and 16:00-19:00, Madrid time). Use find_free_slots.");
    const busy = await this.busy(startUtc, endUtc);
    if (busy.some((b) => b.startUtc < endUtc && b.endUtc > startUtc)) throw new CalendarError("That slot is already taken. Use find_free_slots.");
    this.drafts.push({ startUtc, endUtc });

    const localEnd = formatLocal(endUtc, tz);
    return {
      status: "draft — not sent",
      start: isoWithOffset(startUtc, tz),
      end: isoWithOffset(endUtc, tz),
      // The body a person would POST to /me/events after reviewing it.
      graphEvent: {
        subject: `Visita técnica - ${client.name}`,
        start: { dateTime: `${input.start.slice(0, 16)}:00`, timeZone: tz },
        end: { dateTime: `${localEnd}:00`, timeZone: tz },
        location: { displayName: client.city },
        attendees: [{ emailAddress: { address: client.email, name: client.name }, type: "required" }],
        body: { contentType: "text", content: input.notes ?? "Visita técnica para revisar la instalación." },
      },
    };
  }
}
