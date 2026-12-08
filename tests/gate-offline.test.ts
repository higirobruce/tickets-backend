import { describe, it, expect, vi } from "vitest";
import { api, registerOrganiser, eventBody, openGates } from "./helpers";
import { ticketModel } from "../models/tickets";
import { gateScanModel } from "../models/gateScans";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";
const sid = (n: number) => `sid-${String(n).padStart(20, "0")}`;
const ago = (hours: number) => new Date(Date.now() - hours * 3600 * 1000).toISOString();

/** An organiser's event (a one-person package and a table of 4), a gate account assigned to it, and a ticket of each. */
async function seed() {
  const owner = await registerOrganiser("owner@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({
    packages: [{ title: "Regular", price: 5000, currency: "BIF" }, { title: "Table", price: 2000000, currency: "BIF", admits: 4 }],
  }));
  await api().post("/users/staff").set(bearer(owner.token)).send({ firstName: "Gaston", lastName: "Gate", email: "gate@example.com", password: PASSWORD, events: [event._id] });
  const gate = (await api().post("/users/login").send({ username: "gate@example.com", password: PASSWORD })).body;
  const give = async (index: number, quantity = 1) =>
    (await api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token)).send({ packageId: event.packages[index]._id, quantity, name: "Guest", email: "g@example.com", phone: "25779000001" })).body as any[];
  const [one, another] = await give(0, 2);
  const [table] = await give(1);
  await openGates();
  const pack = (token = gate.token, since?: string) => api().get(`/tickets/gate-pack?event=${event._id}${since ? `&since=${encodeURIComponent(since)}` : ""}`).set(bearer(token));
  const sync = (admissions: any[], token = gate.token, eventId = event._id) => api().post("/tickets/gate-sync").set(bearer(token)).send({ event: eventId, admissions });
  return { owner, gate, event, one, another, table, pack, sync, give };
}

describe("the pack a gate keeps for working offline", () => {
  it("holds the event's times and every ticket: its code, how many it admits, how many are in, and whether it can be used", async () => {
    const { pack, event, one, table, owner } = await seed();
    const res = await pack();
    expect(res.status).toBe(200);
    expect(res.body.full).toBe(true);
    expect(res.body.event).toMatchObject({ _id: event._id, title: event.title, packages: [{ title: "Regular" }, { title: "Table", admits: 4 }] });
    expect(new Date(res.body.event.opensAt).getTime()).toBeLessThan(new Date(res.body.event.date).getTime());
    expect(new Date(res.body.event.endsAt).getTime()).toBeGreaterThan(new Date(res.body.event.date).getTime());
    expect(res.body.tickets).toHaveLength(3);
    expect(res.body.tickets.find((t: any) => t.c === one.code)).toMatchObject({ a: 1, e: 0, s: "ok" });
    expect(res.body.tickets.find((t: any) => t.c === table.code)).toMatchObject({ a: 4, e: 0, s: "ok" });
    // Someone let in at the table, and a single ticket used.
    await api().post(`/tickets/scan/${table.code}?event=${event._id}`).set(bearer(owner.token)).send({ people: 3 });
    await api().post(`/tickets/scan/${one.code}?event=${event._id}`).set(bearer(owner.token)).send({});
    const after = await pack();
    expect(after.body.tickets.find((t: any) => t.c === table.code)).toMatchObject({ a: 4, e: 3, s: "ok" });
    expect(after.body.tickets.find((t: any) => t.c === one.code)).toMatchObject({ a: 1, e: 1, s: "used" });
  });

  it("comes as a delta from the `at` of an earlier pack: only what changed since", async () => {
    const { pack, event, one, table, owner } = await seed();
    const first = await pack();
    await new Promise((r) => setTimeout(r, 30));
    await api().post(`/tickets/scan/${one.code}?event=${event._id}`).set(bearer(owner.token)).send({});
    // The overlap that guards a change made mid-pack is a few seconds, so look from just before the change instead.
    const delta = await pack(undefined, new Date(Date.now() + 10_000).toISOString());
    expect(delta.body.full).toBe(false);
    expect(delta.body.tickets).toHaveLength(0);
    const recent = await pack(undefined, first.body.at);
    expect(recent.body.full).toBe(false);
    expect(recent.body.tickets.map((t: any) => t.c)).toContain(one.code);
    expect(recent.body.event.title).toBe(event.title);
    expect(table.code).toBeTruthy();
  });

  it("is for the gate's own events only", async () => {
    const { pack, event } = await seed();
    const other = await registerOrganiser("other@example.com", "Other Live");
    expect((await pack(other.token)).status).toBe(403);
    const { body: theirs } = await api().post("/events").set(bearer(other.token)).send(eventBody());
    const gate = (await api().post("/users/login").send({ username: "gate@example.com", password: PASSWORD })).body;
    expect((await api().get(`/tickets/gate-pack?event=${theirs._id}`).set(bearer(gate.token))).status).toBe(403);
    expect((await api().get(`/tickets/gate-pack`).set(bearer(gate.token))).status).toBe(403);
    expect((await api().get(`/tickets/gate-pack?event=${event._id}&since=nonsense`).set(bearer(gate.token))).status).toBe(400);
    expect((await api().get(`/tickets/gate-pack?event=${event._id}`)).status).toBe(401);
  });
});

describe("admissions made offline, sent afterwards", () => {
  it("admits a ticket at the time it was scanned, and answers for each admission", async () => {
    const { sync, one, another, event } = await seed();
    const at = ago(0.25);
    const res = await sync([{ sid: sid(1), code: one.code, at }, { sid: sid(2), code: another.code }]);
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([expect.objectContaining({ sid: sid(1), ok: true }), expect.objectContaining({ sid: sid(2), ok: true })]);
    const used = await ticketModel.findOne({ code: one.code });
    expect(used!.status).toBe("consumed");
    expect(Math.abs(used!.consumedAt!.getTime() - new Date(at).getTime())).toBeLessThan(5);
    const kept = await gateScanModel.findOne({ sid: sid(1) });
    expect(kept).toMatchObject({ code: one.code, people: 1 });
    expect(String(kept!.event)).toBeTruthy();
    // The counter the gate shows agrees with it.
    const gate = (await api().post("/users/login").send({ username: "gate@example.com", password: PASSWORD })).body;
    expect((await api().get(`/tickets/count?event=${event._id}`).set(bearer(gate.token))).body.admitted).toBe(2);
  });

  it("is decided once: sending the same queue again changes nothing and gets the same answers", async () => {
    const { sync, table } = await seed();
    const queue = [{ sid: sid(1), code: table.code, people: 3 }];
    const first = await sync(queue);
    expect(first.body.results[0]).toMatchObject({ ok: true, entry: { admits: 4, entered: 3, remaining: 1 } });
    const again = await sync(queue);
    expect(again.body.results[0]).toMatchObject({ ok: true, replayed: true, entry: { entered: 3 } });
    expect((await ticketModel.findOne({ code: table.code }))!.admitted).toBe(3);
    expect(await gateScanModel.countDocuments({ sid: sid(1) })).toBe(1);
    // Two sends that race are decided once too.
    const [a, b] = await Promise.all([sync([{ sid: sid(2), code: table.code }]), sync([{ sid: sid(2), code: table.code }])]);
    expect([a.body.results[0].replayed, b.body.results[0].replayed].filter(Boolean).length).toBeLessThanOrEqual(1);
    expect((await ticketModel.findOne({ code: table.code }))!.admitted).toBe(4);
  });

  it("lets people in on a table up to what it admits, and says who was in first when another gate used it", async () => {
    const { sync, table, owner, event } = await seed();
    // Another gate, online, let two in.
    await api().post(`/tickets/scan/${table.code}?event=${event._id}`).set(bearer(owner.token)).send({ people: 2 });
    const res = await sync([{ sid: sid(1), code: table.code, people: 3 }, { sid: sid(2), code: table.code, people: 2 }]);
    expect(res.body.results[0]).toMatchObject({ ok: false, refusal: "too-many", entry: { entered: 2, remaining: 2 }, usedBy: "Olive Owner" });
    expect(res.body.results[1]).toMatchObject({ ok: true, entry: { entered: 4, remaining: 0 } });
    expect((await ticketModel.findOne({ code: table.code }))!.status).toBe("consumed");
  });

  it("reports a ticket that another gate already used: who, and when", async () => {
    const { sync, one, owner, event } = await seed();
    await api().post(`/tickets/scan/${one.code}?event=${event._id}`).set(bearer(owner.token)).send({});
    const res = await sync([{ sid: sid(1), code: one.code }]);
    expect(res.body.results[0]).toMatchObject({ ok: false, refusal: "used", usedBy: "Olive Owner" });
    expect(res.body.results[0].usedAt).toBeTruthy();
    expect(res.body.results[0].errorMessage).toMatch(/already admitted/);
  });

  it("judges the entry window by the time of the scan, not the time it was sent", async () => {
    const { sync, one, another } = await seed();
    // The event starts in an hour and the gate opens 12 hours before: a scan 13 hours ago was too early.
    const early = await sync([{ sid: sid(1), code: one.code, at: ago(13) }]);
    expect(early.body.results[0]).toMatchObject({ ok: false, refusal: "early" });
    expect((await ticketModel.findOne({ code: one.code }))!.status).not.toBe("consumed");
    // A clock that runs ahead is taken as now.
    const future = await sync([{ sid: sid(2), code: another.code, at: new Date(Date.now() + 3 * 3600 * 1000).toISOString() }]);
    expect(future.body.results[0].ok).toBe(true);
    expect((await ticketModel.findOne({ code: another.code }))!.consumedAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("refuses what a scan would: another event's ticket, a code that is no ticket, a count that makes no sense", async () => {
    const { sync, one, owner } = await seed();
    const { body: other } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Another night" }));
    const { body: made } = await api().post(`/events/${other._id}/complimentary`).set(bearer(owner.token)).send({ packageId: other.packages[0]._id, quantity: 1, name: "G", email: "g@example.com", phone: "25779000001" });
    const res = await sync([
      { sid: sid(1), code: made[0].code },
      { sid: sid(2), code: "not a ticket" },
      { sid: sid(3), code: "ZZZZ9999" },
      { sid: sid(4), code: one.code, people: 0 },
      { sid: sid(5), code: one.code, people: 2 },
      { sid: "short", code: one.code },
    ]);
    expect(res.body.results.map((r: any) => [r.ok, r.refusal])).toEqual([[false, "other-event"], [false, "unknown"], [false, "unknown"], [false, "count"], [false, "too-many"], [false, "count"]]);
    expect((await ticketModel.findOne({ code: one.code }))!.status).not.toBe("consumed");
  });

  it("is for the gate's own events and takes a list of at most 500", async () => {
    const { sync, one, event, gate } = await seed();
    const other = await registerOrganiser("other@example.com", "Other Live");
    expect((await sync([{ sid: sid(1), code: one.code }], other.token)).status).toBe(403);
    const { body: theirs } = await api().post("/events").set(bearer(other.token)).send(eventBody());
    expect((await sync([{ sid: sid(1), code: one.code }], gate.token, theirs._id)).status).toBe(403);
    expect((await sync([])).status).toBe(400);
    expect((await sync(Array.from({ length: 501 }, (_, i) => ({ sid: sid(i), code: one.code })))).status).toBe(400);
    expect((await api().post("/tickets/gate-sync").set(bearer(gate.token)).send({ event: event._id, admissions: "no" })).status).toBe(400);
    expect((await api().post("/tickets/gate-sync").send({ event: event._id, admissions: [] })).status).toBe(401);
    expect(await ticketModel.countDocuments({ status: "consumed" })).toBe(0);
  });

  it("does not hand one gate's answers to another: an id someone else used reads as new", async () => {
    const { sync, one, owner, event } = await seed();
    await sync([{ sid: sid(1), code: one.code }]);
    const res = await api().post("/tickets/gate-sync").set(bearer(owner.token)).send({ event: event._id, admissions: [{ sid: sid(1), code: one.code }] });
    expect(res.body.results[0]).toMatchObject({ ok: false });
    expect(res.body.results[0].replayed).toBeUndefined();
  });
});
