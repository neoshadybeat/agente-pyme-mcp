import { describe, expect, it } from "vitest";
import { FixtureCalendar, Scheduler, graphToUtc, isoWithOffset, offsetMinutes, zonedToUtc, type GraphEvent } from "../src/calendar.ts";
import { fixtureScheduler } from "../src/server.ts";

const MADRID = "Europe/Madrid";
const client = { id: "C002", name: "Clínica Dental Retiro Demo", email: "admin@dental-retiro.example", city: "Madrid" };
// Friday 23 October 2026, before the clocks go back on Sunday 25.
const friday = () => new Date("2026-10-23T05:00:00Z");

describe("time zones (Europe/Madrid, DST ends 2026-10-25)", () => {
  it("uses +02:00 before the change and +01:00 after it", () => {
    expect(offsetMinutes(MADRID, new Date("2026-10-23T08:00:00Z"))).toBe(120);
    expect(offsetMinutes(MADRID, new Date("2026-10-26T08:00:00Z"))).toBe(60);
    expect(zonedToUtc("2026-10-23T09:00", MADRID).toISOString()).toBe("2026-10-23T07:00:00.000Z");
    expect(zonedToUtc("2026-10-26T09:00", MADRID).toISOString()).toBe("2026-10-26T08:00:00.000Z");
    expect(isoWithOffset(new Date("2026-10-26T08:00:00Z"), MADRID)).toBe("2026-10-26T09:00:00+01:00");
  });

  it("rejects a wall-clock time that does not exist (spring forward)", () => {
    expect(() => zonedToUtc("2026-03-29T02:30", MADRID)).toThrow(/does not exist/);
    expect(zonedToUtc("2026-03-29T03:30", MADRID).toISOString()).toBe("2026-03-29T01:30:00.000Z");
  });

  it("reads Graph's offset-less dateTime by its timeZone field, not the host zone", () => {
    // The bug: new Date("2026-10-26T08:00:00.0000000") is read in the host's zone.
    expect(graphToUtc({ dateTime: "2026-10-26T08:00:00.0000000", timeZone: "UTC" }).toISOString()).toBe("2026-10-26T08:00:00.000Z");
    expect(graphToUtc({ dateTime: "2026-10-26T16:00:00.0000000", timeZone: "Romance Standard Time" }).toISOString()).toBe("2026-10-26T15:00:00.000Z");
    expect(graphToUtc({ dateTime: "2026-10-23T16:00:00", timeZone: MADRID }).toISOString()).toBe("2026-10-23T14:00:00.000Z");
  });
});

describe("scheduler", () => {
  it("finds free slots on both sides of the DST change", async () => {
    const { slots } = await fixtureScheduler(friday).freeSlots({ from: "2026-10-23", days: 4, durationMinutes: 60, limit: 100 });
    const starts = slots.map((s) => s.start);
    // Friday: the 08:00 UTC event is 10:00 Madrid (summer time), so 09:00 is free and 10:00 is not.
    expect(starts).toContain("2026-10-23T09:00:00+02:00");
    expect(starts).not.toContain("2026-10-23T10:00:00+02:00");
    // Monday: the same 08:00 UTC is now 09:00 Madrid (winter time), busy until 11:00.
    expect(starts).not.toContain("2026-10-26T09:00:00+01:00");
    expect(starts).toContain("2026-10-26T11:00:00+01:00");
    // 16:00 in a Windows zone name is busy; the weekend is skipped.
    expect(starts).not.toContain("2026-10-26T16:00:00+01:00");
    expect(starts.some((s) => s.startsWith("2026-10-24") || s.startsWith("2026-10-25"))).toBe(false);
    // UTC fields agree with the offsets.
    expect(slots.find((s) => s.start === "2026-10-26T11:00:00+01:00")!.startUtc).toBe("2026-10-26T10:00:00.000Z");
  });

  it("ignores cancelled and 'free' events, never offers past times, respects the lunch break", async () => {
    const s = fixtureScheduler(() => new Date("2026-10-27T07:30:00Z")); // 08:30 Madrid
    const starts = (await s.freeSlots({ from: "2026-10-27", durationMinutes: 60, limit: 100 })).slots.map((x) => x.start);
    expect(starts[0]).toBe("2026-10-27T09:00:00+01:00"); // EV-04 is cancelled
    expect(starts).toContain("2026-10-27T16:00:00+01:00"); // EV-06 is showAs free
    expect(starts).not.toContain("2026-10-27T13:30:00+01:00"); // would run into 14:00
    expect(starts.filter((x) => x >= "2026-10-27T12:00" && x < "2026-10-27T14:00")).toEqual([]); // EV-05 12:00-14:00 Madrid
    const later = fixtureScheduler(() => new Date("2026-10-27T15:10:00Z"));
    expect((await later.freeSlots({ from: "2026-10-27" })).slots[0]!.start).toBe("2026-10-27T16:30:00+01:00");
  });

  it("drafts a visit to the client's own email, in Madrid time, and never double-books", async () => {
    const s = fixtureScheduler(friday);
    const draft = await s.draftVisit(client, { start: "2026-10-26T11:00", durationMinutes: 90 });
    expect(draft.status).toMatch(/not sent/);
    expect(draft.start).toBe("2026-10-26T11:00:00+01:00");
    expect(draft.graphEvent.start).toEqual({ dateTime: "2026-10-26T11:00:00", timeZone: MADRID });
    expect(draft.graphEvent.end).toEqual({ dateTime: "2026-10-26T12:30:00", timeZone: MADRID });
    expect(draft.graphEvent.attendees).toEqual([{ emailAddress: { address: client.email, name: client.name }, type: "required" }]);
    await expect(s.draftVisit(client, { start: "2026-10-26T12:00" })).rejects.toThrow(/taken/);
    await expect(s.draftVisit(client, { start: "2026-10-26T09:30" })).rejects.toThrow(/taken/); // fixture event
    await expect(s.draftVisit(client, { start: "2026-10-24T10:00" })).rejects.toThrow(/working hours/); // Saturday
    await expect(s.draftVisit(client, { start: "2026-10-26T13:30" })).rejects.toThrow(/working hours/); // runs past 14:00
    await expect(s.draftVisit(client, { start: "2026-10-22T10:00" })).rejects.toThrow(/past/);
  });

  it("works with any provider behind the interface", async () => {
    const events: GraphEvent[] = [{ id: "x", subject: "x", start: { dateTime: "2026-10-26T08:00:00", timeZone: "UTC" }, end: { dateTime: "2026-10-26T13:00:00", timeZone: "UTC" } }];
    const s = new Scheduler(new FixtureCalendar(events), { now: friday });
    expect((await s.freeSlots({ from: "2026-10-26" })).slots[0]!.start).toBe("2026-10-26T16:00:00+01:00");
  });
});
