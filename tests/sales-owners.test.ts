import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId } from "./helpers";
import { userModel } from "../models/users";
import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { generateSalt, hashPassword } from "../services/users";
import type { Right } from "../services/rights";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const online = process.env.ONLINE_PAYMENTS;
beforeEach(() => { delete process.env.ONLINE_PAYMENTS; });
afterAll(() => { if (online === undefined) delete process.env.ONLINE_PAYMENTS; else process.env.ONLINE_PAYMENTS = online; });

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";
const phone = { countryCode: "257", phone: "79000100" };

/** An admin, two organisers with an event each, and an unassigned point of sale and merchant from before organisers kept their own. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const one = await registerOrganiser("one@example.com", "One Live");
  const two = await registerOrganiser("two@example.com", "Two Live");
  const as = bearer(admin.token);
  const event = async (who: { token: string }, title: string) => (await api().post("/events").set(bearer(who.token)).send(eventBody({ title, packages: [{ title: "Regular", price: 5000, currency: "BIF" }] }))).body;
  const a = await event(one, "One's night");
  const b = await event(two, "Two's night");
  const legacyPlace = await pointOfSaleModel.create({ name: "Old Bar", address: "Bujumbura" });
  const legacyCode = await merchantModel.create({ code: "900001", name: "Old Ltd" });
  const own = (who: { token: string }) => ({
    add: (path: string, body: object) => api().post(`/organiser/${path}`).set(bearer(who.token)).send(body),
    list: (path: string) => api().get(`/organiser/${path}`).set(bearer(who.token)),
  });
  const member = async (who: { user: any }, rights: Right[], email = "worker@example.com") => {
    const salt = generateSalt();
    await userModel.create({ firstName: "Wale", email, role: "member", organiser: dbId(who.user._id), rights, status: "active", salt, password: hashPassword(PASSWORD, salt) });
    return (await api().post("/users/login").send({ username: email, password: PASSWORD })).body.token as string;
  };
  return { admin, as, one, two, a, b, legacyPlace, legacyCode, own, member };
}

describe("the platform ties merchants and points of sale to organisers", () => {
  it("needs an organiser for a new one, and shows who has it", async () => {
    const w = await world();
    expect((await api().post("/admin/merchants").set(w.as).send({ code: "111111", name: "Lake" })).status).toBe(400);
    expect((await api().post("/admin/merchants").set(w.as).send({ code: "111111", name: "Lake", organiser: "5f0000000000000000000001" })).status).toBe(400);
    expect((await api().post("/admin/merchants").set(w.as).send({ code: "111111", name: "Lake", organiser: w.admin.user._id })).status).toBe(400); // an admin is not an organiser
    const made = await api().post("/admin/merchants").set(w.as).send({ code: "111111", name: "Lake", organiser: w.one.user._id });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ organiser: w.one.user._id, organiserName: "One Live" });
    const rows = (await api().get("/admin/merchants").set(w.as)).body;
    expect(rows.find((r: any) => r.code === "900001")).toMatchObject({ organiser: null, organiserName: null });
  });

  it("lists the ones that still need an organiser, and those of one organiser", async () => {
    const w = await world();
    await api().post("/admin/points-of-sale").set(w.as).send({ name: "Zanzi", address: "Kabezi", organiser: w.one.user._id });
    const none = (await api().get("/admin/points-of-sale?organiser=none").set(w.as)).body;
    expect(none.map((p: any) => p.name)).toEqual(["Old Bar"]);
    const mine = (await api().get(`/admin/points-of-sale?organiser=${w.one.user._id}`).set(w.as)).body;
    expect(mine.map((p: any) => p.name)).toEqual(["Zanzi"]);
  });

  it("assigns an old one to an organiser, and can rename it before that", async () => {
    const w = await world();
    const renamed = await api().put(`/admin/merchants/${w.legacyCode._id}`).set(w.as).send({ code: "900001", name: "Old Ltd 2" });
    expect(renamed.body).toMatchObject({ name: "Old Ltd 2", organiser: null });
    const given = await api().put(`/admin/merchants/${w.legacyCode._id}`).set(w.as).send({ code: "900001", name: "Old Ltd 2", organiser: w.one.user._id });
    expect(given.body.organiser).toBe(w.one.user._id);
    expect((await api().put(`/admin/merchants/${w.legacyCode._id}`).set(w.as).send({ code: "900001", name: "X", organiser: "nonsense" })).status).toBe(400);
  });

  it("gives the agents of an assigned record to the organiser, with only their events, and refuses when others work there", async () => {
    const w = await world();
    const agent = (await api().post("/users/staff").set(w.as).send({ firstName: "Ange", email: "ange@example.com", password: PASSWORD, role: "agent", events: [w.a._id, w.b._id], pointOfSale: String(w.legacyPlace._id), merchants: [String(w.legacyCode._id)], phoneNumber: phone })).body;
    expect(agent.organiser).toBeUndefined();
    const give = (id: any, kind: string, who: any) => api().put(`/admin/${kind}/${id}`).set(w.as).send({ ...(kind === "merchants" ? { code: "900001", name: "Old Ltd" } : { name: "Old Bar", address: "Bujumbura" }), organiser: who.user._id });
    // Asked first, it says who would move and how many events they lose, and changes nothing.
    const preview = await api().put(`/admin/points-of-sale/${w.legacyPlace._id}?preview=1`).set(w.as).send({ name: "Old Bar", address: "Bujumbura", organiser: w.one.user._id });
    expect(preview.body.agents).toEqual([{ _id: agent._id, name: "Ange", dropped: 1 }]);
    expect((await userModel.findById(dbId(agent._id)).lean() as any).organiser).toBeUndefined();
    expect((await pointOfSaleModel.findById(dbId(w.legacyPlace._id)).lean() as any).organiser).toBeUndefined();
    expect((await api().put(`/admin/points-of-sale/${w.legacyPlace._id}?preview=1`).set(w.as).send({ name: "Old Bar", address: "Bujumbura" })).body.agents).toEqual([]);
    expect((await give(w.legacyPlace._id, "points-of-sale", w.one)).status).toBe(200);
    const moved: any = await userModel.findById(dbId(agent._id));
    expect(String(moved.organiser)).toBe(dbId(w.one.user._id));
    expect(moved.events.map(String)).toEqual([dbId(w.a._id)]);
    // Their merchant code is still nobody's, so it can go to the same organiser, but not to another.
    expect((await give(w.legacyCode._id, "merchants", w.two)).status).toBe(409);
    expect((await give(w.legacyCode._id, "merchants", w.one)).status).toBe(200);
    // And a record cannot be handed to another organiser while agents of this one work there.
    expect((await give(w.legacyPlace._id, "points-of-sale", w.two)).status).toBe(409);
  });
});

describe("an organiser keeps their own merchants and points of sale", () => {
  it("adds, lists, changes and deletes their own, and sees no one else's", async () => {
    const w = await world();
    const one = w.own(w.one);
    const place = await one.add("points-of-sale", { name: "Kiosk", address: "Bujumbura" });
    expect(place.status).toBe(201);
    expect(place.body.organiser).toBe(w.one.user._id);
    const code = await one.add("merchants", { code: "444444", name: "Kiosk Ltd", organiser: w.two.user._id });
    expect(code.body.organiser).toBe(w.one.user._id); // the body cannot give it to someone else
    await w.own(w.two).add("merchants", { code: "555555", name: "Two Ltd" });
    expect((await one.list("merchants")).body.map((m: any) => m.code)).toEqual(["444444"]);
    expect((await w.own(w.two).list("merchants")).body.map((m: any) => m.code)).toEqual(["555555"]);
    // Records with no organiser are the platform's to assign: an organiser does not see or touch them.
    expect((await one.list("points-of-sale")).body.map((p: any) => p.name)).toEqual(["Kiosk"]);
    expect((await api().put(`/organiser/points-of-sale/${w.legacyPlace._id}`).set(bearer(w.one.token)).send({ name: "Mine now", address: "X" })).status).toBe(404);
    expect((await api().delete(`/organiser/merchants/${w.legacyCode._id}`).set(bearer(w.one.token))).status).toBe(404);
    expect((await api().put(`/organiser/merchants/${code.body._id}`).set(bearer(w.one.token)).send({ code: "444444", name: "Kiosk Shop" })).body.name).toBe("Kiosk Shop");
    const theirs = (await w.own(w.two).list("merchants")).body[0];
    expect((await api().put(`/organiser/merchants/${theirs._id}`).set(bearer(w.one.token)).send({ code: "555555", name: "Mine" })).status).toBe(404);
    expect((await api().delete(`/organiser/merchants/${theirs._id}`).set(bearer(w.one.token))).status).toBe(404);
    expect((await api().delete(`/organiser/merchants/${code.body._id}`).set(bearer(w.one.token))).status).toBe(200);
  });

  it("uses a merchant code once across the platform, without saying whose it is", async () => {
    const w = await world();
    await w.own(w.one).add("merchants", { code: "666666", name: "One Ltd" });
    const clash = await w.own(w.two).add("merchants", { code: "666666", name: "Two Ltd" });
    expect(clash.status).toBe(409);
    expect(JSON.stringify(clash.body)).not.toMatch(/One/);
  });

  it("is refused to admins, other roles and people without the right, and open to a member with it", async () => {
    const w = await world();
    expect((await api().get("/organiser/merchants").set(w.as)).status).toBe(403);
    expect((await api().get("/organiser/merchants")).status).toBe(401);
    const none = await w.member(w.one, ["events.view"], "none@example.com");
    expect((await api().get("/organiser/merchants").set(bearer(none))).status).toBe(403);
    const viewer = await w.member(w.one, ["merchants.view"], "viewer@example.com");
    expect((await api().get("/organiser/points-of-sale").set(bearer(viewer))).status).toBe(200);
    expect((await api().post("/organiser/points-of-sale").set(bearer(viewer)).send({ name: "K", address: "B" })).status).toBe(403);
    const boss = await w.member(w.one, ["merchants.view", "merchants.manage"], "boss@example.com");
    const made = await api().post("/organiser/points-of-sale").set(bearer(boss)).send({ name: "K", address: "B" });
    expect(made.status).toBe(201);
    expect(made.body.organiser).toBe(w.one.user._id);
    // A member of another organiser holding the right reaches only their own.
    const other = await w.member(w.two, ["merchants.view", "merchants.manage"], "other@example.com");
    expect((await api().get("/organiser/points-of-sale").set(bearer(other))).body).toEqual([]);
  });

  it("is not given to a member who works for no organiser", async () => {
    const w = await world();
    const salt = generateSalt();
    await userModel.create({ firstName: "Lone", email: "lone@example.com", role: "member", rights: ["merchants.view", "merchants.manage"], status: "active", salt, password: hashPassword(PASSWORD, salt) });
    const token = (await api().post("/users/login").send({ username: "lone@example.com", password: PASSWORD })).body.token;
    // Such an account cannot even sign in, and has no route to someone's records.
    expect(token).toBeUndefined();
  });
});

describe("what buyers see", () => {
  it("shows an event the points of its organiser and the platform's, never another organiser's", async () => {
    const w = await world();
    await w.own(w.one).add("points-of-sale", { name: "One's Bar", address: "A" });
    await w.own(w.two).add("points-of-sale", { name: "Two's Bar", address: "B" });
    const names = async (event: any) => (await api().get(`/events/${event._id}/sellers`)).body.points.map((p: any) => p.name).sort();
    expect(await names(w.a)).toEqual(["Old Bar", "One's Bar"]);
    expect(await names(w.b)).toEqual(["Old Bar", "Two's Bar"]);
    // Once it is assigned, the old one stops showing on everyone else's events.
    await api().put(`/admin/points-of-sale/${w.legacyPlace._id}`).set(w.as).send({ name: "Old Bar", address: "Bujumbura", organiser: w.two.user._id });
    expect(await names(w.a)).toEqual(["One's Bar"]);
    expect(await names(w.b)).toEqual(["Old Bar", "Two's Bar"]);
  });

  it("offers only an event's own merchant codes and the platform's to pay to", async () => {
    process.env.ONLINE_PAYMENTS = "on";
    process.env.PAYMENT_PROVIDERS = "mock";
    const { resetProviders } = await import("../services/providers/registry");
    resetProviders();
    try {
      const w = await world();
      await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" });
      await w.own(w.two).add("merchants", { code: "222222", name: "Two Ltd" });
      const offered = async (event?: any) => {
        const providers = (await api().get(`/payments/providers${event ? `?event=${event._id}` : ""}`)).body;
        return (providers.find((p: any) => p.id === "merchant")?.merchants || []).map((m: any) => m.code).sort();
      };
      expect(await offered(w.a)).toEqual(["111111", "900001"]);
      expect(await offered(w.b)).toEqual(["222222", "900001"]);
      expect(await offered()).toEqual(["900001"]);
      // And a payment cannot be claimed against a code of another organiser.
      const theirs = (await w.own(w.two).list("merchants")).body[0];
      const paid = await api().post("/payments/start").send({ provider: "merchant", eventId: w.a._id, packageId: w.a.packages[0]._id, quantity: 1, phone: "79000111", transactionId: "TX-1", merchantId: theirs._id, buyer: { name: "B", email: "b@example.com" } });
      expect(paid.status).toBe(400);
    } finally {
      delete process.env.ONLINE_PAYMENTS;
      delete process.env.PAYMENT_PROVIDERS;
      resetProviders();
    }
  });
});

describe("agents belong to the organiser whose records they use", () => {
  const agentBody = (over: object) => ({ firstName: "Ange", email: "ange@example.com", password: PASSWORD, role: "agent", phoneNumber: phone, ...over });

  it("lets an organiser add an agent with their own point of sale and codes, for their events", async () => {
    const w = await world();
    const place = (await w.own(w.one).add("points-of-sale", { name: "Kiosk", address: "A" })).body;
    const code = (await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" })).body;
    const made = await api().post("/users/staff").set(bearer(w.one.token)).send(agentBody({ events: [w.a._id], pointOfSale: place._id, merchants: [code._id] }));
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ role: "agent", organiser: w.one.user._id });
    const team = (await api().get("/users/staff").set(bearer(w.one.token))).body;
    expect(team.map((p: any) => p.role)).toEqual(["agent"]);
    // They are not another organiser's to see or change.
    expect((await api().get("/users/staff").set(bearer(w.two.token))).body).toEqual([]);
    expect((await api().put(`/users/staff/${made.body._id}/desk`).set(bearer(w.two.token)).send({ pointOfSale: place._id, merchants: [code._id] })).status).toBe(404);
    // Another organiser's event cannot be given to them.
    expect((await api().post("/users/staff").set(bearer(w.one.token)).send(agentBody({ email: "x@example.com", events: [w.b._id], pointOfSale: place._id, merchants: [code._id] }))).status).toBe(400);
  });

  it("refuses an organiser another's records, and the platform's own old ones", async () => {
    const w = await world();
    const place = (await w.own(w.one).add("points-of-sale", { name: "Kiosk", address: "A" })).body;
    const theirs = (await w.own(w.two).add("merchants", { code: "222222", name: "Two Ltd" })).body;
    const mine = (await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" })).body;
    const post = (pointOfSale: any, merchants: any[]) => api().post("/users/staff").set(bearer(w.one.token)).send(agentBody({ events: [w.a._id], pointOfSale, merchants }));
    expect((await post(place._id, [theirs._id])).status).toBe(400);
    expect((await post(w.legacyPlace._id, [mine._id])).status).toBe(400);
    expect((await post(place._id, [w.legacyCode._id])).status).toBe(400);
    expect(await userModel.countDocuments({ role: "agent" })).toBe(0);
  });

  it("makes an agent the organiser's when the platform adds one with the organiser's records, and refuses a mix", async () => {
    const w = await world();
    const place = (await w.own(w.one).add("points-of-sale", { name: "Kiosk", address: "A" })).body;
    const mine = (await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" })).body;
    const theirs = (await w.own(w.two).add("merchants", { code: "222222", name: "Two Ltd" })).body;
    const add = (over: object, email = "ange@example.com") => api().post("/users/staff").set(w.as).send(agentBody({ email, ...over }));
    expect((await add({ events: [w.a._id], pointOfSale: place._id, merchants: [mine._id, theirs._id] })).status).toBe(400);
    expect((await add({ events: [w.b._id], pointOfSale: place._id, merchants: [mine._id] })).status).toBe(400); // another organiser's event
    const made = await add({ events: [w.a._id], pointOfSale: place._id, merchants: [mine._id] }, "ok@example.com");
    expect(made.status).toBe(201);
    expect(made.body.organiser).toBe(w.one.user._id);
    // Old records stay usable together, as an agent of nobody, or of an organiser chosen for them.
    const old = await add({ events: [w.a._id, w.b._id], pointOfSale: String(w.legacyPlace._id), merchants: [String(w.legacyCode._id)] }, "old@example.com");
    expect(old.status).toBe(201);
    expect(old.body.organiser).toBeUndefined();
    const chosen = await add({ organiser: w.two.user._id, events: [w.b._id], pointOfSale: String(w.legacyPlace._id), merchants: [String(w.legacyCode._id)] }, "chosen@example.com");
    expect(chosen.body.organiser).toBe(w.two.user._id);
  });

  it("moves an agent of nobody to an organiser's records and keeps only that organiser's events", async () => {
    const w = await world();
    const agent = (await api().post("/users/staff").set(w.as).send(agentBody({ events: [w.a._id, w.b._id], pointOfSale: String(w.legacyPlace._id), merchants: [String(w.legacyCode._id)] }))).body;
    const place = (await w.own(w.one).add("points-of-sale", { name: "Kiosk", address: "A" })).body;
    const mine = (await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" })).body;
    const moved = await api().put(`/users/staff/${agent._id}/desk`).set(w.as).send({ pointOfSale: place._id, merchants: [mine._id] });
    expect(moved.status).toBe(200);
    const saved: any = await userModel.findById(dbId(agent._id));
    expect(String(saved.organiser)).toBe(dbId(w.one.user._id));
    expect(saved.events.map(String)).toEqual([dbId(w.a._id)]);
  });

  it("links an agent of nobody to an organiser in one step, and the platform can move them to another", async () => {
    const w = await world();
    const desk = { pointOfSale: String(w.legacyPlace._id), merchants: [String(w.legacyCode._id)] };
    const agent = (await api().post("/users/staff").set(w.as).send(agentBody({ events: [w.a._id, w.b._id], ...desk }))).body;
    expect((await api().put(`/users/staff/${agent._id}/desk`).set(w.as).send({ ...desk, organiser: "nonsense" })).status).toBe(400);
    expect((await api().put(`/users/staff/${agent._id}/desk`).set(w.as).send({ ...desk, organiser: w.two.user._id })).status).toBe(200);
    const saved: any = await userModel.findById(dbId(agent._id));
    expect(String(saved.organiser)).toBe(dbId(w.two.user._id));
    expect(saved.events.map(String)).toEqual([dbId(w.b._id)]);
    // The platform can move them to another organiser while their records are nobody's: only that organiser's events stay.
    await userModel.updateOne({ _id: dbId(agent._id) }, { $set: { events: [dbId(w.a._id), dbId(w.b._id)] } });
    expect((await api().put(`/users/staff/${agent._id}/desk`).set(w.as).send({ ...desk, organiser: w.one.user._id })).status).toBe(200);
    const moved: any = await userModel.findById(dbId(agent._id));
    expect(String(moved.organiser)).toBe(dbId(w.one.user._id));
    expect(moved.events.map(String)).toEqual([dbId(w.a._id)]);
    // Not while their records belong to the organiser they leave, nor for an organiser who does not exist.
    const mine = (await w.own(w.one).add("points-of-sale", { name: "Kiosk", address: "A" })).body;
    const code = (await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" })).body;
    expect((await api().put(`/users/staff/${agent._id}/desk`).set(w.as).send({ pointOfSale: mine._id, merchants: [code._id] })).status).toBe(200);
    expect((await api().put(`/users/staff/${agent._id}/desk`).set(w.as).send({ pointOfSale: mine._id, merchants: [code._id], organiser: w.two.user._id })).status).toBe(400);
    expect((await api().put(`/users/staff/${agent._id}/desk`).set(w.as).send({ pointOfSale: mine._id, merchants: [code._id], organiser: "nonsense" })).status).toBe(400);
    expect(String(((await userModel.findById(dbId(agent._id))) as any).organiser)).toBe(dbId(w.one.user._id));
  });

  it("gives a member the agents of their organiser only with the right to the sales points", async () => {
    const w = await world();
    const place = (await w.own(w.one).add("points-of-sale", { name: "Kiosk", address: "A" })).body;
    const code = (await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" })).body;
    await api().post("/users/staff").set(bearer(w.one.token)).send(agentBody({ events: [w.a._id], pointOfSale: place._id, merchants: [code._id] }));
    const gate = await w.member(w.one, ["team.view", "team.manage", "scan"], "gate@example.com");
    expect((await api().get("/users/staff").set(bearer(gate))).body).toEqual([]);
    expect((await api().post("/users/staff").set(bearer(gate)).send(agentBody({ email: "n@example.com", events: [w.a._id], pointOfSale: place._id, merchants: [code._id] }))).status).toBe(403);
    const sales = await w.member(w.one, ["team.view", "team.manage", "merchants.view", "merchants.manage"], "sales@example.com");
    expect((await api().get("/users/staff").set(bearer(sales))).body.map((p: any) => p.role)).toEqual(["agent"]);
    const made = await api().post("/users/staff").set(bearer(sales)).send(agentBody({ email: "n@example.com", events: [w.a._id], pointOfSale: place._id, merchants: [code._id] }));
    expect(made.status).toBe(201);
    expect(made.body.organiser).toBe(w.one.user._id);
  });

  it("stops an agent when their organiser is deactivated", async () => {
    const w = await world();
    const place = (await w.own(w.one).add("points-of-sale", { name: "Kiosk", address: "A" })).body;
    const code = (await w.own(w.one).add("merchants", { code: "111111", name: "One Ltd" })).body;
    await api().post("/users/staff").set(bearer(w.one.token)).send(agentBody({ events: [w.a._id], pointOfSale: place._id, merchants: [code._id] }));
    expect((await api().post("/users/login").send({ username: "ange@example.com", password: PASSWORD })).status).toBe(200);
    await userModel.updateOne({ email: "one@example.com" }, { $set: { status: "deactivated" } });
    const again = await api().post("/users/login").send({ username: "ange@example.com", password: PASSWORD });
    expect(again.status).toBeGreaterThanOrEqual(400);
  });
});
