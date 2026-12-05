import { describe, it, expect, vi, beforeEach } from "vitest";
import { eventState, endOf } from "../services/eventTiming";
import { settlePayment } from "../services/payments";
import { resetProviders } from "../services/providers/registry";
import { eventModel } from "../models/events";
import { paymentModel } from "../models/payments";
import { api, eventBody, registerAndLogin, registerOrganiser, seedEvent, dbId } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
beforeEach(() => { process.env.PAYMENTS_MODE = "mock"; resetProviders(); });

const HOUR = 60 * 60 * 1000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
/** A time as the form sends it: to the minute. */
const typed = (value: string | Date) => new Date(Math.floor(new Date(value).getTime() / 60000) * 60000).toISOString();
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** An organiser with one event running from `start` to `end` hours from now (no end when null). */
async function running(start: number, end: number | null, extra: any = {}) {
  const owner = await registerOrganiser();
  const stored = await seedEvent({
    owner: dbId(owner.user._id),
    date: new Date(at(start)),
    ...(end === null ? {} : { endDate: new Date(at(end)) }),
    packages: [{ title: "Regular", price: 5000, currency: "BIF", capacity: 50 }],
    ...extra,
  });
  const key = stored.slug as string;
  const pkg: any = stored.packages[0];
  return {
    owner,
    stored,
    key,
    buy: () => api().post("/payments/start").send({ provider: "mock", eventId: String(stored._id), packageId: String(pkg._id), quantity: 1, phone: "79000111" }),
    act: (action: string, token = owner.token) => api().post(`/events/${key}/status`).set(bearer(token)).send({ action }),
    edit: (body: any) => api().put(`/events/${key}`).set(bearer(owner.token)).send(body),
    now: async () => (await eventModel.findById(stored._id))!,
  };
}

describe("an event's state follows its dates", () => {
  const event = { date: "2030-01-01T18:00:00Z", endDate: "2030-01-01T23:00:00Z" };
  const state = (when: string, over: any = {}) => eventState({ ...event, ...over }, new Date(when));

  it("is upcoming until the start, ongoing until the end, then ended", () => {
    expect(state("2030-01-01T17:59:59Z")).toBe("upcoming");
    expect(state("2030-01-01T18:00:00Z")).toBe("ongoing");
    expect(state("2030-01-01T22:59:59Z")).toBe("ongoing");
    expect(state("2030-01-01T23:00:00Z")).toBe("ended");
  });

  it("spans midnight and several days", () => {
    const festival = { endDate: "2030-01-03T02:00:00Z" };
    expect(state("2030-01-02T12:00:00Z", festival)).toBe("ongoing");
    expect(state("2030-01-03T02:00:00Z", festival)).toBe("ended");
  });

  it("takes an event without an end time to last six hours", () => {
    expect(endOf({ date: event.date }).toISOString()).toBe("2030-01-02T00:00:00.000Z");
    expect(state("2030-01-01T23:59:00Z", { endDate: undefined })).toBe("ongoing");
    expect(state("2030-01-02T00:00:00Z", { endDate: undefined })).toBe("ended");
  });

  it("ignores statuses that used to be picked by hand", () => {
    for (const status of ["upcoming", "pending", "ongoing", "expired", "scheduled", undefined]) {
      expect(state("2030-01-01T10:00:00Z", { status })).toBe("upcoming");
      expect(state("2030-01-02T10:00:00Z", { status })).toBe("ended");
    }
  });

  it("lets a person's cancelled or postponed win over the dates", () => {
    for (const when of ["2030-01-01T10:00:00Z", "2030-01-01T19:00:00Z", "2030-02-01T00:00:00Z"]) {
      expect(state(when, { status: "cancelled" })).toBe("cancelled");
      expect(state(when, { status: "postponed" })).toBe("postponed");
    }
  });
});

describe("buying tickets", () => {
  it.each([
    ["upcoming", 24, 30, {}],
    ["ongoing, selling at the door", -1, 3, {}],
    ["about to end", -5, 0.02, {}],
    ["upcoming but once marked expired", 24, 30, { status: "expired" }],
    ["started an hour ago with no end time", -1, null, {}],
  ])("is open when the event is %s", async (_name, start, end, extra) => {
    const e = await running(start as number, end as number | null, extra);
    expect((await e.buy()).status).toBe(200);
  });

  it.each([
    ["over", -6, -1, {}, /ended/],
    ["over but still marked upcoming", -48, -40, { status: "upcoming" }, /ended/],
    ["seven hours old with no end time", -7, null, {}, /ended/],
    ["cancelled", 24, 30, { status: "cancelled" }, /cancelled/],
    ["postponed", 24, 30, { status: "postponed" }, /postponed/],
    ["unpublished", 24, 30, { published: false }, /not on sale/],
  ])("is closed when the event is %s", async (_name, start, end, extra, message) => {
    const e = await running(start as number, end as number | null, extra);
    const res = await e.buy();
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toMatch(message as RegExp);
    expect(await paymentModel.countDocuments()).toBe(0);
    expect((await e.now()).packages[0].sold).toBe(0);
  });

  it("still issues the tickets of a payment made before the event closed", async () => {
    const e = await running(-6, -1, { status: "cancelled" });
    const payment = await paymentModel.create({ refId: "paid-late", provider: "mock", amount: 5000, currency: "BIF", event: e.stored._id, ticketPackage: e.stored.packages[0], quantity: 1 });
    const result = await settlePayment(payment, { outcome: "successful", providerRef: "R", raw: {} });
    expect(result.body.tickets).toHaveLength(1);
  });

  it("leaves sold tickets alone, and the gate still reads them after the end but admits nobody", async () => {
    const e = await running(-1, 3);
    const [ticket] = (await e.buy()).body.tickets;
    await eventModel.updateOne({ _id: e.stored._id }, { $set: { endDate: new Date(at(-0.5)) } });
    expect((await e.buy()).status).toBe(400);
    expect((await api().get(`/tickets/${ticket.code}`)).body.status).toBe("pending");
    expect((await api().get(`/tickets/scan/${ticket.code}`).set(bearer(e.owner.token))).status).toBe(200);
    const late = await api().post(`/tickets/scan/${ticket.code}`).set(bearer(e.owner.token));
    expect([late.status, late.body.refusal, late.body.admitted]).toEqual([409, "ended", false]);
    expect((await api().get(`/tickets/${ticket.code}`)).body.status).toBe("pending");
  });
});

describe("admitting at the gate", () => {
  /** A ticket bought while sales are open, with the event then moved to the hours and status asked for. */
  async function ticketFor(start: number, end: number, status = "scheduled") {
    const e = await running(1, 3);
    const [ticket] = (await e.buy()).body.tickets;
    await eventModel.updateOne({ _id: e.stored._id }, { $set: { date: new Date(at(start)), endDate: new Date(at(end)), status } });
    const gate = (path: "scan" | "consume") => api().post(`/tickets/${path}/${ticket.code}`).set(bearer(e.owner.token));
    const unused = async () => (await api().get(`/tickets/${ticket.code}`)).body.status === "pending";
    return { gate, unused };
  }

  it.each([
    ["from 12 hours before the start", 11.9, 15],
    ["while the event runs", -1, 3],
  ])("is allowed %s", async (_when, start, end) => {
    const { gate } = await ticketFor(start, end);
    expect((await gate("scan")).body.admitted).toBe(true);
  });

  it.each([
    ["more than 12 hours before the start", 12.1, 15, "scheduled", "early", /not open yet\. It opens /],
    ["after the end", -5, -0.1, "scheduled", "ended", /has ended/],
    ["to a cancelled event", -1, 3, "cancelled", "cancelled", /has been cancelled/],
    ["to a postponed event", -1, 3, "postponed", "postponed", /has been postponed/],
  ])("is refused %s, by either way in, and the ticket stays unused", async (_when, start, end, status, refusal, message) => {
    const { gate, unused } = await ticketFor(start, end, status);
    for (const path of ["scan", "consume"] as const) {
      const res = await gate(path);
      expect([res.status, res.body.refusal]).toEqual([409, refusal]);
      expect(res.body.errorMessage).toMatch(message);
    }
    expect(await unused()).toBe(true);
  });

  it("still says a used ticket is used once the event is over", async () => {
    const { gate } = await ticketFor(-1, 3);
    await gate("scan");
    await eventModel.updateMany({}, { $set: { endDate: new Date(at(-0.1)) } });
    expect((await gate("scan")).body.refusal).toBe("used");
  });
});

describe("creating an event", () => {
  const create = async (body: any) => {
    const owner = await registerOrganiser();
    return api().post("/events").set(bearer(owner.token)).send(eventBody(body));
  };

  it("keeps the start and end, and starts as scheduled whatever is sent", async () => {
    const res = await create({ date: at(24), endDate: at(30), status: "cancelled" });
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("scheduled");
    const pub = await api().get(`/events/${res.body.slug}`);
    expect(new Date(pub.body.endDate).getTime() - new Date(pub.body.date).getTime()).toBeCloseTo(6 * HOUR, -3);
  });

  it("may already be under way", async () => {
    expect((await create({ date: at(-1), endDate: at(2) })).status).toBe(201);
  });

  it("without an end time shows one six hours after the start", async () => {
    const res = await create({ date: "2030-05-01T16:00:00.000Z" });
    expect((await api().get(`/events/${res.body.slug}`)).body.endDate).toBe("2030-05-01T22:00:00.000Z");
  });

  it.each([
    ["the end before the start", { date: at(24), endDate: at(23) }, /end after it starts/],
    ["the end equal to the start", { date: "2030-05-01T16:00:00Z", endDate: "2030-05-01T16:00:00Z" }, /end after it starts/],
    ["dates already over", { date: at(-10), endDate: at(-2) }, /already be over/],
    ["an old start and no end", { date: at(-10) }, /already be over/],
    ["a nonsense end", { date: at(24), endDate: "soon" }, /Check the event's dates/],
    ["a nonsense start", { date: "someday" }, /Check the event's dates/],
  ])("is refused with %s", async (_name, body, message) => {
    const res = await create(body);
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toMatch(message as RegExp);
    expect(await eventModel.countDocuments()).toBe(0);
  });
});

describe("editing an event's dates", () => {
  it("moving the start keeps the length", async () => {
    const e = await running(24, 27);
    const res = await e.edit({ date: typed(at(48)) });
    expect(res.status).toBe(200);
    const saved = await e.now();
    expect(saved.endDate!.getTime() - saved.date.getTime()).toBeGreaterThan(3 * HOUR - 61000);
    expect(saved.endDate!.getTime() - saved.date.getTime()).toBeLessThan(3 * HOUR + 61000);
  });

  it("a later end reopens sales on an ended event", async () => {
    const e = await running(-6, -1);
    expect((await e.buy()).status).toBe(400);
    expect((await e.edit({ endDate: typed(at(2)) })).status).toBe(200);
    expect((await e.buy()).status).toBe(200);
  });

  it("refuses an end before the start", async () => {
    const e = await running(24, 30);
    const res = await e.edit({ endDate: typed(at(20)) });
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toMatch(/end after it starts/);
  });

  it("other changes to an event that is over are still allowed", async () => {
    const e = await running(-48, -40);
    const saved = await e.now();
    const res = await e.edit({ title: "Renamed", date: typed(saved.date), endDate: typed(saved.endDate!) });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe("Renamed");
  });

  it("never changes the status", async () => {
    const e = await running(24, 30);
    for (const status of ["cancelled", "postponed", "expired"]) await e.edit({ status });
    expect((await e.now()).status).toBe("scheduled");
    expect((await e.buy()).status).toBe(200);
  });

  it("an event without an end keeps following the six hours when moved", async () => {
    const e = await running(24, null);
    await e.edit({ date: typed(at(48)) });
    expect((await e.now()).endDate).toBeUndefined();
  });
});

describe("postpone and cancel", () => {
  it("postponing stops sales until a new date is saved", async () => {
    const e = await running(24, 30);
    expect((await e.act("postpone")).body.status).toBe("postponed");
    expect((await e.buy()).status).toBe(400);

    // Saving the form without touching the dates (they go back to the minute) changes nothing.
    const saved = await e.now();
    await e.edit({ title: "Same dates", date: typed(saved.date), endDate: typed(saved.endDate!) });
    expect((await e.now()).status).toBe("postponed");
    // Nor does a new end time alone: it is not a new date.
    await e.edit({ endDate: typed(at(31)) });
    expect((await e.now()).status).toBe("postponed");

    expect((await e.edit({ date: typed(at(72)), endDate: typed(at(75)) })).body.status).toBe("scheduled");
    expect((await e.buy()).status).toBe(200);
  });

  it("a postponed event whose old date has passed waits for a new one", async () => {
    const e = await running(-48, -40, { status: "postponed" });
    expect((await e.act("resume")).body.errorMessage).toMatch(/Save new dates first/);
    await e.edit({ date: typed(at(-30)), endDate: typed(at(-25)) });
    expect((await e.now()).status).toBe("postponed"); // that date has passed too
    await e.edit({ date: typed(at(48)), endDate: typed(at(52)) });
    expect((await e.buy()).status).toBe(200);
  });

  it("cancelling stops sales, shows publicly, and can be undone", async () => {
    const e = await running(24, 30);
    expect((await e.act("cancel")).body.status).toBe("cancelled");
    expect((await e.buy()).status).toBe(400);
    expect((await api().get(`/events/${e.key}`)).body.status).toBe("cancelled");
    expect((await api().get("/events")).body).toHaveLength(1);
    await e.edit({ date: typed(at(96)) });
    expect((await e.now()).status).toBe("cancelled"); // a new date does not revive it
    expect((await e.act("resume")).body.status).toBe("scheduled");
    expect((await e.buy()).status).toBe(200);
  });

  it.each([
    ["an upcoming event", 24, 30, {}, { postpone: 200, cancel: 200, resume: 409 }],
    ["an ongoing event", -1, 3, {}, { postpone: 200, cancel: 200, resume: 409 }],
    ["an ended event", -9, -2, {}, { postpone: 409, cancel: 409, resume: 409 }],
    ["a postponed event", 24, 30, { status: "postponed" }, { postpone: 200, cancel: 200, resume: 200 }],
    ["a postponed event past its old date", -9, -2, { status: "postponed" }, { postpone: 200, cancel: 200, resume: 409 }],
    ["a cancelled event", 24, 30, { status: "cancelled" }, { postpone: 409, cancel: 200, resume: 200 }],
    ["a cancelled event past its date", -9, -2, { status: "cancelled" }, { postpone: 409, cancel: 200, resume: 409 }],
  ])("allows only what makes sense for %s", async (_name, start, end, extra, expected) => {
    const e = await running(start, end, extra);
    const before = (await e.now()).status;
    for (const [action, status] of Object.entries(expected as Record<string, number>)) {
      await eventModel.updateOne({ _id: e.stored._id }, { $set: { status: before } });
      expect([action, (await e.act(action)).status]).toEqual([action, status]);
    }
  });

  it("refuses anything that is not one of the three actions", async () => {
    const e = await running(24, 30);
    for (const action of ["", "expired", "scheduled", "constructor", "__proto__"]) expect((await e.act(action)).status).toBe(400);
    expect((await e.now()).status).toBe("scheduled");
  });

  it("is only for the event's organiser or an admin", async () => {
    const admin = await registerAndLogin("admin@example.com");
    const e = await running(24, 30);
    const other = await registerOrganiser("other@example.com", "Other");
    await api().post("/users/staff").set(bearer(e.owner.token)).send({ firstName: "Gate", email: "g@example.com", password: "pw-123456" });
    const staff = (await api().post("/users/login").send({ username: "g@example.com", password: "pw-123456" })).body;
    expect((await api().post(`/events/${e.key}/status`).send({ action: "cancel" })).status).toBe(401);
    expect((await e.act("cancel", other.token)).status).toBe(403);
    expect((await e.act("cancel", staff.token)).status).toBe(403);
    expect((await e.now()).status).toBe("scheduled");
    expect((await e.act("cancel", admin.token)).status).toBe(200);
  });
});
