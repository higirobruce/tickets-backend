import { describe, it, expect, vi } from "vitest";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { ticketModel } from "../models/tickets";
import { MEMBER_RIGHTS } from "../services/rights";
import { generateSalt, hashPassword } from "../services/users";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, openGates } from "./helpers";
import { mailbox } from "./mailbox";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PERSON = { firstName: "Aline", lastName: "N", email: "aline@example.com", rights: ["events.view", "attendees.view", "scan"] };

/** An organiser with an event and a paid ticket, another organiser, and an admin. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const one = await registerOrganiser("one@example.com", "One");
  const two = await registerOrganiser("two@example.com", "Two");
  const event = (await api().post("/events").set(bearer(one.token)).send(eventBody({ title: "A" }))).body;
  const foreign = (await api().post("/events").set(bearer(two.token)).send(eventBody({ title: "B" }))).body;
  await openGates();
  await ticketModel.create({ number: 1, qrCode: "x", event: dbId(event._id), phone: "25779000001", payment: { provider: "mock", amount: 5000, currency: "RWF", phone: "25779000001" }, buyer: { name: "Bea", email: "bea@example.com" }, ticketPackage: { ...event.packages[0], _id: dbId(event.packages[0]._id) } });
  return { admin, one, two, event, foreign };
}

/** Adds a person as their organiser would, and has them choose a password, as the emailed link lets them. */
async function addPerson(organiserToken: string, over: object = {}) {
  const mail = mailbox();
  mail.on();
  try {
    await mail.flush();
    mail.reset();
    const body = { ...PERSON, ...over };
    const made = await api().post("/organiser/users").set(bearer(organiserToken)).send(body);
    expect(made.status).toBe(201);
    await mail.flush();
    const token = mail.sent.at(-1).text.match(/reset\?token=([0-9a-f]+)&invite=1/)![1];
    expect((await api().post("/users/reset").send({ token, password: "chosen-pw-1" })).status).toBe(200);
    const login = await api().post("/users/login").send({ username: body.email, password: "chosen-pw-1" });
    return { id: made.body._id as string, token: login.body.token as string, user: login.body.user, made: made.body };
  } finally {
    mail.off();
  }
}

describe("an organiser adding their own people", () => {
  const mail = mailbox();

  it("emails a link to choose a password, and gives only rights an organiser can give", async () => {
    const { one } = await world();
    const add = (over: object = {}) => api().post("/organiser/users").set(bearer(one.token)).send({ ...PERSON, ...over });
    expect((await add()).status).toBe(409); // no email, no invitation, no account
    mail.on();
    try {
      await mail.flush();
      mail.reset();
      expect((await add({ rights: [] })).status).toBe(400);
      expect((await add({ rights: ["everything"] })).status).toBe(400);
      for (const platform of ["organisers.view", "organisers.manage", "payments.view", "payments.manage", "merchants.view", "desk"]) {
        expect((await add({ rights: [platform] })).status, platform).toBe(400);
      }
      expect((await add({ email: "ONE@example.com" })).status).toBe(409);

      const made = await add();
      expect(made.status).toBe(201);
      expect(made.body.rights).toEqual(["events.view", "attendees.view", "scan"]);
      expect(made.body.role).toBe("member");
      expect(made.body.invitePending).toBe(true);
      for (const secret of ["password", "salt", "reset", "accessHistory"]) expect(made.body).not.toHaveProperty(secret);

      await mail.flush();
      expect(mail.sent).toHaveLength(1);
      const token = mail.sent[0].text.match(/reset\?token=([0-9a-f]+)&invite=1/)![1];
      expect((await api().post("/users/reset").send({ token, password: "chosen-pw-1" })).status).toBe(200);
      const login = await api().post("/users/login").send({ username: "aline@example.com", password: "chosen-pw-1" });
      expect(login.body.user.role).toBe("member");
      expect(login.body.user.rights).toEqual(["events.view", "attendees.view", "scan"]);

      const saved: any = await userModel.findOne({ email: "aline@example.com" });
      expect(String(saved.organiser)).toBe(dbId(one.user._id));
      expect(saved.accessHistory).toHaveLength(1);
    } finally {
      mail.off();
    }
  });

  it("is for organisers alone: admins, platform users, gate staff and members are refused", async () => {
    const { admin, one } = await world();
    const member = await addPerson(one.token);
    const salt = generateSalt();
    await userModel.create({ firstName: "Pat", email: "pat@example.com", role: "platform", rights: [...MEMBER_RIGHTS], status: "active", salt, password: hashPassword("pw-123456", salt) });
    const platform = (await api().post("/users/login").send({ username: "pat@example.com", password: "pw-123456" })).body.token;
    const staff = await api().post("/users/staff").set(bearer(one.token)).send({ firstName: "Gate", email: "gate@example.com", password: "pw-123456", events: [] });
    expect(staff.status).toBe(201);
    const gate = (await api().post("/users/login").send({ username: "gate@example.com", password: "pw-123456" })).body.token;
    for (const token of [admin.token, platform, gate, member.token]) {
      expect((await api().get("/organiser/users").set(bearer(token))).status).toBe(403);
      expect((await api().post("/organiser/users").set(bearer(token)).send(PERSON)).status).toBe(403);
      expect((await api().put(`/organiser/users/${member.id}`).set(bearer(token)).send(PERSON)).status).toBe(403);
      expect((await api().delete(`/organiser/users/${member.id}`).set(bearer(token))).status).toBe(403);
    }
    expect((await api().get("/organiser/users")).status).toBe(401);
  });

  it("lists, changes and removes only their own people", async () => {
    const { one, two } = await world();
    const mine = await addPerson(one.token);
    const theirs = await addPerson(two.token, { email: "bob@example.com" });
    const list = (await api().get("/organiser/users").set(bearer(one.token))).body;
    expect(list.map((p: any) => p.email)).toEqual(["aline@example.com"]);

    const edit = (id: string, token: string, over: object = {}) => api().put(`/organiser/users/${id}`).set(bearer(token)).send({ ...PERSON, ...over });
    expect((await edit(theirs.id, one.token)).status).toBe(404);
    expect((await api().put(`/organiser/users/${theirs.id}/status`).set(bearer(one.token)).send({ status: "deactivated" })).status).toBe(404);
    expect((await api().post(`/organiser/users/${theirs.id}/invite`).set(bearer(one.token))).status).toBe(404);
    expect((await api().delete(`/organiser/users/${theirs.id}`).set(bearer(one.token))).status).toBe(404);
    expect(await userModel.countDocuments({ email: "bob@example.com" })).toBe(1);

    const changed = await edit(mine.id, one.token, { rights: ["events.view", "events.manage"] });
    expect(changed.status).toBe(200);
    expect(changed.body.rights).toEqual(["events.view", "events.manage"]);
    expect((await edit(mine.id, one.token, { rights: ["desk"] })).status).toBe(400);
    const saved: any = await userModel.findOne({ email: "aline@example.com" });
    expect(saved.accessHistory.map((h: any) => [...h.rights])).toEqual([["events.view", "attendees.view", "scan"], ["events.view", "events.manage"]]);

    expect((await api().delete(`/organiser/users/${mine.id}`).set(bearer(one.token))).status).toBe(200);
    expect(await userModel.countDocuments({ email: "aline@example.com" })).toBe(0);
    expect((await api().get("/events/mine").set(bearer(mine.token))).status).toBe(401);
  });

  it("can be switched off and on, and an admin cannot turn an account into one", async () => {
    const { admin, one } = await world();
    const person = await addPerson(one.token);
    const set = (status: string) => api().put(`/organiser/users/${person.id}/status`).set(bearer(one.token)).send({ status });
    expect((await set("pending")).status).toBe(400);
    expect((await set("deactivated")).body.status).toBe("deactivated");
    expect((await api().get("/events/mine").set(bearer(person.token))).status).toBe(401);
    expect((await api().post("/users/login").send({ username: "aline@example.com", password: "chosen-pw-1" })).status).not.toBe(200);
    expect((await set("active")).body.status).toBe("active");
    expect((await api().get("/events/mine").set(bearer(person.token))).status).toBe(200);

    const role = await api().put(`/admin/users/${person.id}`).set(bearer(admin.token)).send({ role: "member" });
    expect(role.status).toBe(400);
  });
});

describe("what a member of an organiser can do", () => {
  it("works on all of the organiser's events and none of another's", async () => {
    const { one, event, foreign } = await world();
    const person = await addPerson(one.token, { rights: ["events.view", "events.manage", "attendees.view"] });
    const mine = (await api().get("/events/mine").set(bearer(person.token))).body;
    expect(mine.map((e: any) => e.title)).toEqual(["A"]);

    expect((await api().get(`/events/${event._id}/dashboard`).set(bearer(person.token))).status).toBe(200);
    expect((await api().get(`/events/${event._id}/tickets`).set(bearer(person.token))).status).toBe(200);
    expect((await api().get(`/events/${foreign._id}/dashboard`).set(bearer(person.token))).status).toBe(403);
    expect((await api().put(`/events/${foreign._id}`).set(bearer(person.token)).send({ title: "Mine now" })).status).toBe(403);

    // What they create is the organiser's, whatever owner they ask for.
    const made = await api().post("/events").set(bearer(person.token)).send(eventBody({ title: "New one", owner: dbId(foreign.owner) }));
    expect(made.status).toBe(201);
    const stored: any = await eventModel.findOne({ title: "New one" });
    expect(String(stored.owner)).toBe(dbId(one.user._id));
    expect((await api().get("/events/mine").set(bearer(person.token))).body.map((e: any) => e.title).sort()).toEqual(["A", "New one"]);
  });

  it("sees money only with the revenue right, and buyers only with the attendees right", async () => {
    const { one, event } = await world();
    const person = await addPerson(one.token, { rights: ["events.view"] });
    const board = async () => (await api().get(`/events/${event._id}/dashboard`).set(bearer(person.token))).body;
    let seen = await board();
    expect(seen.totals).not.toHaveProperty("revenue");
    expect(seen.recent).toEqual([]);

    await api().put(`/organiser/users/${person.id}`).set(bearer(one.token)).send({ ...PERSON, email: "aline@example.com", rights: ["events.view", "attendees.view"] });
    seen = await board();
    expect(seen.recent).toHaveLength(1);
    expect(seen.recent[0].payment?.amount).toBeUndefined();
    const list = (await api().get(`/events/${event._id}/tickets`).set(bearer(person.token))).body;
    expect(list.tickets[0].payment?.amount).toBeUndefined();

    await api().put(`/organiser/users/${person.id}`).set(bearer(one.token)).send({ ...PERSON, email: "aline@example.com", rights: ["events.view", "attendees.view", "revenue"] });
    seen = await board();
    expect(seen.totals).toHaveProperty("revenue");
    expect(seen.recent[0].payment.amount).toBe(5000);
  });

  it("takes effect at once when a right is taken away", async () => {
    const { one, event } = await world();
    const person = await addPerson(one.token, { rights: ["events.view"] });
    const open = async () => (await api().get(`/events/${event._id}/dashboard`).set(bearer(person.token))).status;
    expect(await open()).toBe(200);
    await api().put(`/organiser/users/${person.id}`).set(bearer(one.token)).send({ ...PERSON, email: "aline@example.com", rights: ["scan"] });
    expect(await open()).toBe(403);
  });

  it("stops when the organiser is deactivated, and when it has no organiser", async () => {
    const { admin, one, event } = await world();
    const person = await addPerson(one.token, { rights: ["events.view"] });
    const open = async () => (await api().get(`/events/${event._id}/dashboard`).set(bearer(person.token))).status;
    expect(await open()).toBe(200);
    await api().put(`/admin/users/${one.user._id}/status`).set(bearer(admin.token)).send({ status: "deactivated" });
    const blocked = await api().get(`/events/${event._id}/dashboard`).set(bearer(person.token));
    expect(blocked.status).toBe(401);
    expect(blocked.body.errorMessage).toMatch(/organiser you work for is not active/);
    await api().put(`/admin/users/${one.user._id}/status`).set(bearer(admin.token)).send({ status: "active" });
    expect(await open()).toBe(200);
    await userModel.updateOne({ email: "aline@example.com" }, { $unset: { organiser: "" } });
    expect(await open()).toBe(401);
  });

  it("adds gate staff for the organiser only with the team and scanning rights, never agents, never for others", async () => {
    const { one, two, foreign } = await world();
    const person = await addPerson(one.token, { rights: ["events.view", "team.view", "team.manage"] });
    const staffBody = (email: string, over: object = {}) => ({ firstName: "Gate", email, password: "pw-123456", events: [], ...over });
    const add = (email: string, over: object = {}) => api().post("/users/staff").set(bearer(person.token)).send(staffBody(email, over));
    expect((await add("gate1@example.com")).status).toBe(403); // team without scanning

    await api().put(`/organiser/users/${person.id}`).set(bearer(one.token)).send({ ...PERSON, email: "aline@example.com", rights: ["team.manage", "scan"] });
    const made = await add("gate1@example.com");
    expect(made.status).toBe(201);
    expect(String((await userModel.findOne({ email: "gate1@example.com" }) as any).organiser)).toBe(dbId(one.user._id));
    // Another organiser's event cannot be assigned, and an agent cannot be added.
    expect((await add("gate2@example.com", { events: [foreign._id] })).status).toBe(400);
    const agent = await add("agent1@example.com", { role: "agent" });
    expect((await userModel.findOne({ email: "agent1@example.com" }) as any)?.role ?? "staff").toBe("staff");
    expect(agent.status).toBe(201);

    // They see and change their organiser's gate staff, and nobody else's.
    const others = await api().post("/users/staff").set(bearer(two.token)).send(staffBody("theirs@example.com"));
    expect(others.status).toBe(201);
    const list = (await api().get("/users/staff").set(bearer(person.token))).body.map((m: any) => m.email).sort();
    expect(list).toEqual(["agent1@example.com", "gate1@example.com"]);
    expect((await api().put(`/users/staff/${others.body._id}/profile`).set(bearer(person.token)).send({ firstName: "X" })).status).toBe(404);
    expect((await api().post(`/users/staff/${others.body._id}/password`).set(bearer(person.token)).send({})).status).toBe(404);
    expect((await api().delete(`/users/staff/${others.body._id}`).set(bearer(person.token))).status).toBe(404);
    expect((await api().delete(`/users/staff/${made.body._id}`).set(bearer(person.token))).status).toBe(200);
  });

  it("scans the organiser's tickets with the scanning right, and no other organiser's", async () => {
    const { one, event, foreign } = await world();
    const person = await addPerson(one.token, { rights: ["scan"] });
    expect((await api().get(`/tickets/count?event=${event._id}`).set(bearer(person.token))).status).toBe(200);
    expect((await api().get(`/tickets/count?event=${foreign._id}`).set(bearer(person.token))).status).toBe(403);
    expect((await api().get("/events/assigned").set(bearer(person.token))).body.map((e: any) => e.title)).toEqual(["A"]);
  });

  it("is told apart from the admin: an admin can reset their password, and they cannot reach the admin's lists", async () => {
    const { admin, one } = await world();
    const person = await addPerson(one.token, { rights: ["events.view", "attendees.view"] });
    for (const path of ["/admin/payments", "/admin/overview", "/admin/merchants", "/users"]) {
      expect((await api().get(path).set(bearer(person.token))).status, path).toBe(403);
    }
    const reset = await api().post(`/users/${person.id}/password`).set(bearer(admin.token)).send({ generate: true });
    expect(reset.status).toBe(200);
    expect(typeof reset.body.password).toBe("string");
  });
});
