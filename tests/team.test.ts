import { describe, it, expect, vi } from "vitest";
import { assignExistingStaff } from "../services/team";
import { roleOf } from "../middleware/auth";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { ticketModel } from "../models/tickets";
import { api, registerAndLogin, registerOrganiser, eventBody, seedEvent, dbId, seedDesk, openGates } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";
const person = (email: string, over: any = {}) => ({ firstName: "Team", email, password: PASSWORD, ...over });
const login = async (email: string) => (await api().post("/users/login").send({ username: email, password: PASSWORD })).body.token as string;

/** Two organisers with two events each, and an admin. A ticket per event, numbered 1 to 4. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const one = await registerOrganiser("one@example.com", "One");
  const two = await registerOrganiser("two@example.com", "Two");
  const make = async (owner: any, title: string) => (await api().post("/events").set(bearer(owner.token)).send(eventBody({ title }))).body;
  const events = { a: await make(one, "A"), b: await make(one, "B"), c: await make(two, "C"), d: await make(two, "D") };
  await openGates();
  await ticketModel.create(Object.values(events).map((e: any, i) => ({ number: i + 1, qrCode: "x", event: dbId(e._id) })));
  const add = async (token: string, email: string, over: any = {}) => {
    const res = await api().post("/users/staff").set(bearer(token)).send(person(email, { ...(over.role === "agent" ? await seedDesk() : {}), ...over }));
    return { res, id: res.body._id as string, token: res.status === 201 ? await login(email) : "" };
  };
  /** Which of tickets 1 to 4 this login may look up at the gate. */
  const reach = async (token: string) => {
    const open: number[] = [];
    for (const n of [1, 2, 3, 4]) if ((await api().get(`/tickets/scan/${n}`).set(bearer(token))).status === 200) open.push(n);
    return open;
  };
  const assign = (token: string, id: string, ids: any) => api().put(`/users/staff/${id}/events`).set(bearer(token)).send({ events: ids });
  return { admin, one, two, events, add, reach, assign };
}

describe("gate staff work only on their assigned events", () => {
  it("an account with no events can admit nobody", async () => {
    const { one, add, reach } = await world();
    const gate = await add(one.token, "gate@example.com");
    expect(gate.res.status).toBe(201);
    expect(await reach(gate.token)).toEqual([]);
    expect((await api().get("/tickets").set(bearer(gate.token))).body).toEqual([]);
    expect((await api().get("/events/assigned").set(bearer(gate.token))).body).toEqual([]);
  });

  it("an organiser assigns their own staff to their own events, and changes apply at once", async () => {
    const { one, events, add, reach, assign } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id] });
    expect(await reach(gate.token)).toEqual([1]);
    expect((await api().post("/tickets/scan/2").set(bearer(gate.token))).status).toBe(403);
    expect((await assign(one.token, gate.id, [events.b._id])).status).toBe(200);
    expect(await reach(gate.token)).toEqual([2]);
    expect((await api().get("/events/assigned").set(bearer(gate.token))).body.map((e: any) => e.title)).toEqual(["B"]);
    await assign(one.token, gate.id, [events.a._id, events.b._id, events.a._id]);
    expect(await reach(gate.token)).toEqual([1, 2]);
    await assign(one.token, gate.id, []);
    expect(await reach(gate.token)).toEqual([]);
  });

  it("an organiser cannot hand out another organiser's events, in any form", async () => {
    const { one, events, add, assign, reach } = await world();
    const bad = await add(one.token, "bad@example.com", { events: [events.c._id] });
    expect(bad.res.status).toBe(400);
    expect(await userModel.countDocuments({ email: "bad@example.com" })).toBe(0);
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id] });
    for (const list of [[events.c._id], [events.a._id, events.c._id], ["nonsense"], ["5f0000000000000000000001"], "all", undefined, null]) {
      expect([JSON.stringify(list), (await assign(one.token, gate.id, list)).status]).toEqual([JSON.stringify(list), 400]);
    }
    expect(await reach(gate.token)).toEqual([1]);
    // Naming another organiser does not move the account there.
    const sneaky = await add(one.token, "sneaky@example.com", { organiser: "5f0000000000000000000001" });
    expect(sneaky.res.body.role).toBe("staff");
    expect(sneaky.res.body.organiser).toBe(one.user._id);
    // An agent needs a point of sale and merchant codes of the organiser's own.
    expect((await add(one.token, "agent@example.com", { role: "agent", phoneNumber: { countryCode: "257", phone: "79000100" } })).res.status).toBe(400);
  });

  it("an organiser sees and changes their own gate staff only, never agents", async () => {
    const { admin, one, two, events, add, assign } = await world();
    const mine = await add(one.token, "mine@example.com");
    const theirs = await add(two.token, "theirs@example.com");
    const agent = await add(admin.token, "agent@example.com", { role: "agent" });
    expect((await api().get("/users/staff").set(bearer(one.token))).body.map((u: any) => u.email)).toEqual(["mine@example.com"]);
    for (const id of [theirs.id, agent.id]) {
      expect((await assign(one.token, id, [events.a._id])).status).toBe(404);
      expect((await api().delete(`/users/staff/${id}`).set(bearer(one.token))).status).toBe(404);
    }
    expect((await assign(one.token, mine.id, [events.a._id])).status).toBe(200);
  });

  it("staff and agents cannot manage the team, not even themselves", async () => {
    const { admin, one, events, add, assign } = await world();
    const gate = await add(one.token, "gate@example.com");
    const agent = await add(admin.token, "agent@example.com", { role: "agent" });
    for (const who of [gate, agent]) {
      expect((await assign(who.token, who.id, [events.c._id])).status).toBe(403);
      expect((await api().get("/users/staff").set(bearer(who.token))).status).toBe(403);
      expect((await api().post("/users/staff").set(bearer(who.token)).send(person("x@example.com"))).status).toBe(403);
    }
  });

  it("the admin manages everyone; an organiser's staff stays within that organiser", async () => {
    const { admin, one, events, add, assign, reach } = await world();
    const gate = await add(one.token, "gate@example.com");
    const platform = await add(admin.token, "door@example.com", { events: [events.a._id, events.c._id] });
    const agent = await add(admin.token, "agent@example.com", { role: "agent", events: [events.d._id] });
    expect(agent.res.body.role).toBe("agent");
    expect(agent.res.body.organiser).toBeUndefined();
    expect(await reach(platform.token)).toEqual([1, 3]);
    expect((await assign(admin.token, gate.id, [events.c._id])).status).toBe(400);
    expect((await assign(admin.token, gate.id, [events.b._id])).status).toBe(200);
    expect((await assign(admin.token, agent.id, [events.a._id])).status).toBe(200);
    const list = (await api().get("/users/staff").set(bearer(admin.token))).body;
    expect(list.map((u: any) => [u.email, u.role, u.organiserName, u.status])).toEqual([
      ["gate@example.com", "staff", "One", "active"], ["door@example.com", "staff", undefined, "active"], ["agent@example.com", "agent", undefined, "active"],
    ]);
    expect((await api().delete(`/users/staff/${agent.id}`).set(bearer(admin.token))).status).toBe(200);
    expect((await api().get("/events/assigned").set(bearer(agent.token))).status).toBe(401);
  });

  it("staff lose an event that moves to another organiser", async () => {
    const { admin, one, two, events, add, reach } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id] });
    await api().put(`/events/${events.a._id}`).set(bearer(admin.token)).send({ owner: two.user._id });
    expect(await reach(gate.token)).toEqual([]);
  });

  it("organisers and admins keep working without assignments", async () => {
    const { admin, one, reach } = await world();
    expect(await reach(one.token)).toEqual([1, 2]);
    expect(await reach(admin.token)).toEqual([1, 2, 3, 4]);
  });

  it("an event may not take the address the team's event list uses", async () => {
    expect((await seedEvent({ title: "Assigned" })).slug).toBe("assigned-2");
  });
});

describe("gate accounts made before assignments", () => {
  it("keep the events they could work on, once; later events must be assigned", async () => {
    const { admin, one, events, reach } = await world();
    await api().post("/events").set(bearer(admin.token)).send(eventBody({ title: "Admins Own" }));
    await ticketModel.create({ number: 50, qrCode: "x", event: (await eventModel.findOne({ title: "Admins Own" }))!._id });
    const old = async (email: string, organiser?: any) => {
      await api().post("/users").set(bearer(admin.token)).send(person(email));
      await userModel.collection.updateOne({ email }, { $unset: { events: "" }, ...(organiser ? { $set: { organiser } } : {}) });
    };
    const adminId = (await userModel.findOne({ email: "admin@example.com" }))!._id;
    const oneId = (await userModel.findOne({ email: "one@example.com" }))!._id;
    await old("theirs@example.com", oneId);
    await old("platform@example.com");
    await old("filed-under-admin@example.com", adminId);

    expect(await assignExistingStaff()).toBe(3);
    expect(await reach(await login("theirs@example.com"))).toEqual([1, 2]);
    expect(await reach(await login("platform@example.com"))).toEqual([1, 2, 3, 4]);
    const filed = (await userModel.findOne({ email: "filed-under-admin@example.com" }))!;
    expect(filed.organiser).toBeUndefined();
    expect(filed.events).toHaveLength(1);

    const later = (await api().post("/events").set(bearer(one.token)).send(eventBody({ title: "Later" }))).body;
    await ticketModel.create({ number: 60, qrCode: "x", event: dbId(later._id) });
    expect((await api().get("/tickets/scan/60").set(bearer(await login("platform@example.com")))).status).toBe(403);
    expect(await assignExistingStaff()).toBe(0);
    expect(events.a.title).toBe("A");
  });

  it("organisers and admins are left alone", async () => {
    await world();
    await assignExistingStaff();
    expect(await userModel.countDocuments({ events: { $exists: true } })).toBe(0);
  });

  it("a role this version does not know gets no power", () => {
    expect(roleOf({ role: "cashier" })).toBe("staff");
    expect(roleOf({})).toBe("admin"); // accounts from before roles
    expect(roleOf({ role: "agent" })).toBe("agent");
  });
});

describe("the All events option", () => {
  const allOf = (token: string, ids: string[]) => api().get("/events/assigned").set(bearer(token)).then((r) => r.body.map((e: any) => e.title).sort());

  it("an organiser's staff get every event of that organiser, new ones included, and never another's", async () => {
    const { one, events, add, reach, assign } = await world();
    const gate = await add(one.token, "gate@example.com", { allEvents: true });
    expect(gate.res.status).toBe(201);
    expect(gate.res.body.allEvents).toBe(true);
    expect(await reach(gate.token)).toEqual([1, 2]);
    const fresh = (await api().post("/events").set(bearer(one.token)).send(eventBody({ title: "Fresh" }))).body;
    await ticketModel.create({ number: 70, qrCode: "x", event: dbId(fresh._id) });
    expect((await api().get("/tickets/scan/70").set(bearer(gate.token))).status).toBe(200);
    expect(await allOf(gate.token, [])).toEqual(["A", "B", "Fresh"]);
    expect((await api().get("/tickets/scan/3").set(bearer(gate.token))).status).toBe(403);
    expect((await assign(one.token, gate.id, [events.a._id])).status).toBe(200);
    expect(await reach(gate.token)).toEqual([1, 2]); // the list is kept, but "all" still wins
  });

  it("platform gate staff and agents get every organiser's events, new ones included", async () => {
    const { admin, one, two, add, reach } = await world();
    const door = await add(admin.token, "door@example.com", { allEvents: true });
    const agent = await add(admin.token, "agent@example.com", { role: "agent", allEvents: true });
    expect(await reach(door.token)).toEqual([1, 2, 3, 4]);
    await api().post("/events").set(bearer(two.token)).send(eventBody({ title: "Later" }));
    expect(await allOf(door.token, [])).toEqual(["A", "B", "C", "D", "Later"]);
    expect((await api().get("/agent/payments").set(bearer(agent.token))).status).toBe(200);
    expect(one.token).toBeTruthy();
  });

  it("an agent with all events handles any event's merchant payment", async () => {
    process.env.PAYMENT_PROVIDERS = "mock";
    const { resetProviders } = await import("../services/providers/registry");
    resetProviders();
    try {
      const { admin, one, two, add } = await world();
      const bif = (title: string) => eventBody({ title, packages: [{ title: "Regular", price: 5000, currency: "BIF" }] });
      const mine = (await api().post("/events").set(bearer(one.token)).send(bif("Mine"))).body;
      const theirs = (await api().post("/events").set(bearer(two.token)).send(bif("Theirs"))).body;
      const agent = await add(admin.token, "agent@example.com", { role: "agent", allEvents: true });
      const send = (event: any, id: string, phone: string) => api().post("/payments/start")
        .send({ provider: "merchant", eventId: event._id, packageId: event.packages[0]._id, quantity: 1, phone, transactionId: id });
      const first = await send(theirs, "ALL-0001", "79000111");
      expect(first.status).toBe(202);
      expect((await api().get("/agent/payments").set(bearer(agent.token))).body.payments).toHaveLength(1);
      const done = await api().post(`/agent/payments/${first.body.refId}/approve`).set(bearer(agent.token)).send({ amount: 5000 });
      expect(done.status).toBe(200);
      const plain = await add(admin.token, "plain@example.com", { role: "agent", events: [mine._id] });
      expect((await send(theirs, "ALL-0002", "79000222")).status).toBe(202);
      expect((await api().get("/agent/payments").set(bearer(plain.token))).body.payments).toEqual([]);
    } finally {
      resetProviders();
    }
  });

  it("can be switched on and off for an existing person, and goes back to their list", async () => {
    const { one, events, add, reach, assign } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id] });
    expect(await reach(gate.token)).toEqual([1]);
    const on = await api().put(`/users/staff/${gate.id}/events`).set(bearer(one.token)).send({ allEvents: true });
    expect(on.status).toBe(200);
    expect(on.body.allEvents).toBe(true);
    expect(on.body.events).toHaveLength(1); // the list was not touched
    expect(await reach(gate.token)).toEqual([1, 2]);
    const off = await api().put(`/users/staff/${gate.id}/events`).set(bearer(one.token)).send({ allEvents: false, events: [events.b._id] });
    expect(off.body).toMatchObject({ allEvents: false });
    expect(await reach(gate.token)).toEqual([2]);
    expect((await assign(one.token, gate.id, [])).status).toBe(200);
    expect(await reach(gate.token)).toEqual([]);
    const list = (await api().get("/users/staff").set(bearer(one.token))).body;
    expect(list[0].allEvents).toBe(false);
  });

  it("is refused in any form other than on or off", async () => {
    const { one, add } = await world();
    for (const value of ["yes", 1, "true", null, {}, []]) {
      expect([JSON.stringify(value), (await add(one.token, "x@example.com", { allEvents: value })).res.status]).toEqual([JSON.stringify(value), 400]);
    }
    const gate = await add(one.token, "gate@example.com");
    for (const value of ["yes", 1, null]) {
      expect((await api().put(`/users/staff/${gate.id}/events`).set(bearer(one.token)).send({ allEvents: value })).status).toBe(400);
    }
    expect(await userModel.countDocuments({ email: "x@example.com" })).toBe(0);
  });

  it("only the right people can change it", async () => {
    const { admin, one, two, add } = await world();
    const gate = await add(one.token, "gate@example.com");
    const agent = await add(admin.token, "agent@example.com", { role: "agent" });
    const body = { allEvents: true };
    expect((await api().put(`/users/staff/${gate.id}/events`).set(bearer(two.token)).send(body)).status).toBe(404);
    expect((await api().put(`/users/staff/${agent.id}/events`).set(bearer(one.token)).send(body)).status).toBe(404);
    for (const who of [gate, agent]) expect((await api().put(`/users/staff/${gate.id}/events`).set(bearer(who.token)).send(body)).status).toBe(403);
    expect((await api().put(`/users/staff/${gate.id}/events`).send(body)).status).toBe(401);
    expect((await userModel.findOne({ email: "gate@example.com" }))!.allEvents).toBeUndefined();
  });

  it("does nothing for organisers and admins, who cannot be given it", async () => {
    const { admin, one, reach } = await world();
    await userModel.updateOne({ email: "one@example.com" }, { $set: { allEvents: true } });
    expect(await reach(one.token)).toEqual([1, 2]);
    expect((await api().post("/users").set(bearer(admin.token)).send(person("x@example.com", { role: "organiser", allEvents: true }))).status).toBe(201);
    expect((await userModel.findOne({ email: "x@example.com" }))!.allEvents).toBeUndefined();
  });

  it("an organiser's staff lose events that move to another organiser, and stop when the organiser is deactivated", async () => {
    const { admin, one, two, events, add, reach } = await world();
    const gate = await add(one.token, "gate@example.com", { allEvents: true });
    await api().put(`/events/${events.a._id}`).set(bearer(admin.token)).send({ owner: two.user._id });
    expect(await reach(gate.token)).toEqual([2]);
    await api().put(`/admin/users/${one.user._id}/status`).set(bearer(admin.token)).send({ status: "deactivated" });
    expect((await api().get("/events/assigned").set(bearer(gate.token))).status).toBe(401);
  });
});

describe("scanning for one chosen event", () => {
  const scan = (token: string, code: string | number, event?: string, method: "get" | "post" = "post") =>
    api()[method](`/tickets/scan/${code}${event ? `?event=${event}` : ""}`).set(bearer(token));

  it("admits tickets of that event and refuses every other, naming the other when they work on it too", async () => {
    const { one, events, add } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id, events.b._id] });
    const ok = await scan(gate.token, 1, events.a._id);
    expect(ok.status).toBe(200);
    expect(ok.body.admitted).toBe(true);
    const wrong = await scan(gate.token, 2, events.a._id);
    expect(wrong.status).toBe(403);
    expect(wrong.body.errorMessage).toBe("This ticket is for B, not A");
    expect((await ticketModel.findOne({ number: 2 }))!.status).toBe("pending");
    expect((await scan(gate.token, 2, events.a._id, "get")).status).toBe(403);
    expect((await scan(gate.token, 2, events.b._id)).body.admitted).toBe(true);
  });

  it("tells a scanner nothing about events they do not work on", async () => {
    const { one, events, add } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id] });
    const stranger = await scan(gate.token, 3, events.a._id);
    expect(stranger.status).toBe(403);
    expect(stranger.body.errorMessage).toBe("This ticket is not for one of your events");
    expect((await scan(gate.token, 1, events.c._id)).body.errorMessage).toBe("You are not assigned to this event");
    for (const bad of ["nonsense", "5f0000000000000000000001", "%00"]) expect((await scan(gate.token, 1, bad)).status).toBe(403);
    expect((await ticketModel.countDocuments({ status: "consumed" }))).toBe(0);
  });

  it("works as before when no event is given, and for the admin and organisers", async () => {
    const { admin, one, events, add } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id, events.b._id] });
    expect((await scan(gate.token, 1)).body.admitted).toBe(true);
    expect((await scan(admin.token, 3, events.c._id)).body.admitted).toBe(true);
    expect((await scan(admin.token, 4, events.c._id)).body.errorMessage).toBe("This ticket is for D, not C");
    expect((await scan(one.token, 2, events.b._id)).body.admitted).toBe(true);
    expect((await scan(one.token, 1, events.b._id)).status).toBe(403);
  });

  it("counts what has been admitted, for those who work on the event", async () => {
    const { one, two, events, add } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id] });
    await ticketModel.create([{ number: 11, qrCode: "x", event: dbId(events.a._id) }, { number: 12, qrCode: "x", event: dbId(events.a._id) }]);
    const count = (token: string, event: string) => api().get(`/tickets/count?event=${event}`).set(bearer(token));
    expect((await count(gate.token, events.a._id)).body).toEqual({ admitted: 0, total: 3 });
    await scan(gate.token, 1, events.a._id);
    await scan(gate.token, 12, events.a._id);
    expect((await count(gate.token, events.a._id)).body).toEqual({ admitted: 2, total: 3 });
    expect((await count(one.token, events.a._id)).status).toBe(200);
    for (const res of [await count(gate.token, events.b._id), await count(two.token, events.a._id), await count(gate.token, "nonsense"), await api().get("/tickets/count").set(bearer(gate.token))]) {
      expect(res.status).toBe(403);
    }
    expect((await api().get(`/tickets/count?event=${events.a._id}`)).status).toBe(401);
  });

  it("is not for agents", async () => {
    const { admin, events, add } = await world();
    const agent = await add(admin.token, "agent@example.com", { role: "agent", allEvents: true });
    expect((await scan(agent.token, 1, events.a._id)).status).toBe(403);
    expect((await api().get(`/tickets/count?event=${events.a._id}`).set(bearer(agent.token))).status).toBe(403);
  });
});

describe("correcting a team member's details", () => {
  const edit = (token: string, id: string, body: any) => api().put(`/users/staff/${id}/profile`).set(bearer(token)).send(body);

  it("changes the name and the username they log in with, and nothing else", async () => {
    const { admin, one, events, add, reach } = await world();
    const gate = await add(one.token, "gate@example.com", { events: [events.a._id] });
    const res = await edit(one.token, gate.id, { firstName: " Grace ", lastName: "Gate", email: " Grace@Example.com ", role: "admin", password: "other-pass-1" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ firstName: "Grace", lastName: "Gate", email: "grace@example.com", role: "staff" });
    expect(res.body.password).toBeUndefined();
    expect(await login("grace@example.com")).toBeTruthy();
    expect(await login("gate@example.com")).toBeFalsy();
    expect(await reach(gate.token)).toEqual([1]);
    expect((await edit(admin.token, gate.id, { lastName: "" })).body).toMatchObject({ firstName: "Grace", lastName: "" });
  });

  it("refuses a missing name, a bad email and another account's email, changing nothing", async () => {
    const { one, add } = await world();
    const gate = await add(one.token, "gate@example.com");
    await add(one.token, "other@example.com");
    for (const [body, status] of [[{ firstName: " " }, 400], [{ firstName: "x".repeat(101) }, 400], [{ email: "gate@nowhere" }, 400], [{ firstName: "New", email: "other@example.com" }, 409]] as const) {
      expect((await edit(one.token, gate.id, body)).status, JSON.stringify(body)).toBe(status);
    }
    expect(await userModel.findById(dbId(gate.id))).toMatchObject({ firstName: "Team", email: "gate@example.com" });
  });

  it("is only for those who manage the account", async () => {
    const { admin, one, two, add } = await world();
    const gate = await add(one.token, "gate@example.com");
    const agent = await add(admin.token, "agent@example.com", { role: "agent" });
    expect((await edit(two.token, gate.id, { firstName: "Taken" })).status).toBe(404);
    expect((await edit(one.token, agent.id, { firstName: "Taken" })).status).toBe(404);
    expect((await edit(gate.token, gate.id, { firstName: "Taken" })).status).toBe(403);
    expect((await edit(admin.token, agent.id, { firstName: "Aline" })).status).toBe(200);
  });
});
