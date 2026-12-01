import { describe, it, expect, vi } from "vitest";
import { assignExistingStaff } from "../services/team";
import { roleOf } from "../middleware/auth";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { ticketModel } from "../models/tickets";
import { api, registerAndLogin, registerOrganiser, eventBody, seedEvent, dbId } from "./helpers";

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
  await ticketModel.create(Object.values(events).map((e: any, i) => ({ number: i + 1, qrCode: "x", event: dbId(e._id) })));
  const add = async (token: string, email: string, over: any = {}) => {
    const res = await api().post("/users/staff").set(bearer(token)).send(person(email, over));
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
    const sneaky = await add(one.token, "sneaky@example.com", { organiser: "5f0000000000000000000001", role: "agent" });
    expect(sneaky.res.body.role).toBe("staff");
    expect(sneaky.res.body.organiser).toBe(one.user._id);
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
