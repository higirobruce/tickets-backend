import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetProviders } from "../services/providers/registry";
import { adoptConfiguredMerchant } from "../services/merchantProfiles";
import { merchantModel } from "../models/merchants";
import { paymentModel } from "../models/payments";
import { userModel } from "../models/users";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const envSnap = { ...process.env };
beforeEach(() => { process.env.PAYMENT_PROVIDERS = "mock"; resetProviders(); });
afterEach(() => { process.env = { ...envSnap }; resetProviders(); });

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";
const login = async (email: string) => (await api().post("/users/login").send({ username: email, password: PASSWORD })).body.token as string;

/** An admin, an organiser with two events, two merchants and one point of sale. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser();
  const as = bearer(admin.token);
  const merchant = async (code: string, name: string) => (await api().post("/admin/merchants").set(as).send({ code, name, organiser: owner.user._id })).body;
  const place = (await api().post("/admin/points-of-sale").set(as).send({ name: "Zanzi Bar", address: "Bujumbura, AVE 18 Kabezi", organiser: owner.user._id })).body;
  const lake = await merchant("111111", "Lake Ltd");
  const hill = await merchant("222222", "Hill Ltd");
  const make = async (title: string) => (await api().post("/events").set(bearer(owner.token))
    .send(eventBody({ title, packages: [{ title: "Regular", price: 5000, currency: "BIF" }] }))).body;
  const mine = await make("Mine");
  const other = await make("Other");
  const addAgent = (email: string, over: any = {}) => api().post("/users/staff").set(as)
    .send({ firstName: "Ange", email, password: PASSWORD, role: "agent", events: [mine._id], pointOfSale: place._id, merchants: [lake._id], phoneNumber: { countryCode: "257", phone: "79000100" }, ...over });
  let n = 0;
  const pay = (merchantId: any, on = mine, over: any = {}) => api().post("/payments/start")
    .send({ provider: "merchant", eventId: on._id, packageId: on.packages[0]._id, quantity: 1, phone: `7900${String(++n).padStart(4, "0")}`, transactionId: `TX-${1000 + n}`, merchantId, ...over });
  const waiting = async (token: string) => (await api().get("/agent/payments").set(bearer(token))).body.payments;
  return { admin, owner, as, place, lake, hill, mine, other, addAgent, pay, waiting };
}

describe("merchants and points of sale", () => {
  it("are kept by admins only", async () => {
    const w = await world();
    for (const path of ["/admin/merchants", "/admin/points-of-sale"]) {
      expect((await api().get(path)).status).toBe(401);
      expect((await api().get(path).set(bearer(w.owner.token))).status).toBe(403);
      expect((await api().post(path).set(bearer(w.owner.token)).send({ code: "333333", name: "X", address: "Y" })).status).toBe(403);
    }
  });

  it("can be added, changed and listed, and a code is used once", async () => {
    const w = await world();
    expect(w.lake).toMatchObject({ code: "111111", name: "Lake Ltd", agents: 0 });
    expect((await api().post("/admin/merchants").set(w.as).send({ code: "111111", name: "Again", organiser: w.owner.user._id })).status).toBe(409);
    for (const body of [{ code: "1", name: "X", organiser: w.owner.user._id }, { code: "333333", name: " ", organiser: w.owner.user._id }, { code: { $ne: null }, name: "X", organiser: w.owner.user._id }]) {
      expect((await api().post("/admin/merchants").set(w.as).send(body)).status).toBe(400);
    }
    expect((await api().post("/admin/points-of-sale").set(w.as).send({ name: "Kiosk", organiser: w.owner.user._id })).status).toBe(400);
    const changed = await api().put(`/admin/merchants/${w.lake._id}`).set(w.as).send({ code: "11 11 99", name: "Lake Shore Ltd" });
    expect(changed.body).toMatchObject({ code: "111199", name: "Lake Shore Ltd" });
    expect((await api().get("/admin/merchants").set(w.as)).body.map((m: any) => m.name)).toEqual(["Hill Ltd", "Lake Shore Ltd"]);
  });

  it("counts agents; a place with agents or a code with waiting payments cannot be removed", async () => {
    const w = await world();
    expect((await w.addAgent("a@example.com", { merchants: [w.lake._id, w.hill._id] })).status).toBe(201);
    expect((await api().get("/admin/merchants").set(w.as)).body.map((m: any) => m.agents)).toEqual([1, 1]);
    expect((await api().delete(`/admin/points-of-sale/${w.place._id}`).set(w.as)).status).toBe(409);

    const { body } = await w.pay(w.lake._id);
    expect((await api().delete(`/admin/merchants/${w.lake._id}`).set(w.as)).status).toBe(409);
    await api().post(`/agent/payments/${body.refId}/reject`).set(w.as).send({});
    expect((await api().delete(`/admin/merchants/${w.lake._id}`).set(w.as)).status).toBe(200);

    const agent: any = await userModel.findOne({ email: "a@example.com" });
    expect(agent.merchants.map(String)).toEqual([dbId(w.hill._id)]);
    // The payment still says where the money was sent.
    expect((await paymentModel.findOne({ refId: body.refId }))!.merchant).toMatchObject({ code: "111111", name: "Lake Ltd" });
  });
});

describe("an agent's point of sale and merchant codes", () => {
  it("are required when the agent is created", async () => {
    const w = await world();
    expect((await w.addAgent("a@example.com", { pointOfSale: undefined })).body.errorMessage).toMatch(/point of sale/i);
    expect((await w.addAgent("a@example.com", { merchants: [] })).body.errorMessage).toMatch(/merchant code/i);
    expect((await w.addAgent("a@example.com", { merchants: [w.place._id] })).status).toBe(400);
    expect((await w.addAgent("a@example.com", { pointOfSale: [w.place._id, w.place._id] })).status).toBe(400);
    const ok = await w.addAgent("a@example.com", { merchants: [w.lake._id, w.hill._id], events: [w.mine._id, w.other._id] });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ pointOfSale: w.place._id, merchants: [w.lake._id, w.hill._id] });
  });

  it("can be changed by an admin, and gate staff have none", async () => {
    const w = await world();
    const agent = (await w.addAgent("a@example.com")).body;
    const gate = (await api().post("/users/staff").set(w.as).send({ firstName: "G", email: "g@example.com", password: PASSWORD, pointOfSale: w.place._id, merchants: [w.lake._id] })).body;
    expect(gate.pointOfSale).toBeUndefined();
    const move = (id: string, body: any, as: any = w.as) => api().put(`/users/staff/${id}/desk`).set(as).send(body);
    expect((await move(agent._id, { pointOfSale: w.place._id, merchants: [w.hill._id] })).status).toBe(200);
    expect((await move(agent._id, { pointOfSale: w.place._id, merchants: [] })).status).toBe(400);
    expect((await move(gate._id, { pointOfSale: w.place._id, merchants: [w.hill._id] })).status).toBe(404);
    // The agent belongs to the organiser now, who may move them, but only among their own records.
    expect((await move(agent._id, {}, bearer(w.owner.token))).status).toBe(400);
    const desk = (await api().get("/agent/desk").set(bearer(await login("a@example.com")))).body;
    expect(desk).toMatchObject({ merchants: [{ code: "222222" }], pointOfSale: { name: "Zanzi Bar" } });
  });
});

describe("which payments an agent handles", () => {
  it("asks the buyer which code they paid when there are several", async () => {
    const w = await world();
    expect((await w.pay(undefined)).status).toBe(400);
    expect((await w.pay(w.place._id)).status).toBe(400);
    const sent = await w.pay(w.hill._id);
    expect(sent.status).toBe(202);
    expect((await w.waiting(w.admin.token))[0].merchant).toEqual({ code: "222222", name: "Hill Ltd" });
  });

  it("only those sent to their codes, for their events", async () => {
    const w = await world();
    await w.addAgent("a@example.com");
    const agent = await login("a@example.com");
    const own = (await w.pay(w.lake._id, w.mine)).body.refId;
    const otherCode = (await w.pay(w.hill._id, w.mine)).body.refId;
    const otherEvent = (await w.pay(w.lake._id, w.other)).body.refId;

    expect((await w.waiting(agent)).map((p: any) => p.refId)).toEqual([own]);
    expect(await w.waiting(w.admin.token)).toHaveLength(3);
    for (const refId of [otherCode, otherEvent]) {
      expect((await api().post(`/agent/payments/${refId}/approve`).set(bearer(agent)).send({ amount: 5000 })).status).toBe(403);
      expect((await api().post(`/agent/payments/${refId}/reject`).set(bearer(agent)).send({})).status).toBe(403);
    }
    expect((await api().post(`/agent/payments/${own}/approve`).set(bearer(agent)).send({ amount: 5000 })).status).toBe(200);
  });

  it("registers a payment only to one of their codes", async () => {
    const w = await world();
    await w.addAgent("a@example.com");
    const agent = await login("a@example.com");
    const register = (merchantId: any) => api().post("/agent/register").set(bearer(agent))
      .send({ merchantId, eventId: w.mine._id, packageId: w.mine.packages[0]._id, quantity: 1, phone: "68000222", transactionId: "WALK-9", amount: 5000, buyer: { email: "buyer@example.com" } });
    expect((await register(undefined)).status).toBe(400);
    expect((await register(w.hill._id)).status).toBe(403);
    const ok = await register(w.lake._id);
    expect(ok.status).toBe(200);
    expect((await paymentModel.findOne({ transactionId: "WALK-9" }))!.merchant!.code).toBe("111111");
  });

  it("shows the merchant on the admin's payments, searchable and in the export", async () => {
    const w = await world();
    await w.pay(w.lake._id);
    await w.pay(w.hill._id);
    const found = (await api().get("/admin/payments?q=Hill%20Ltd").set(w.as)).body;
    expect(found.total).toBe(1);
    expect(found.payments[0].merchant).toMatchObject({ code: "222222", name: "Hill Ltd" });
    const csv = (await api().get("/admin/payments.csv?q=111111").set(w.as)).text;
    expect(csv).toContain("111111,Lake Ltd");
    expect(csv).not.toContain("Hill Ltd");
  });
});

describe("a server set up with TIKMONEY_MERCHANT_CODE", () => {
  it("gets a merchant made from it once, with its waiting payments and agents", async () => {
    await registerAndLogin("admin@example.com");
    await userModel.create({ firstName: "Old", email: "old@example.com", role: "agent" });
    await paymentModel.create({ refId: "old-1", provider: "merchant", status: "PENDING" });
    expect(await adoptConfiguredMerchant()).toBe(false);

    process.env.TIKMONEY_MERCHANT_CODE = "778899";
    expect(await adoptConfiguredMerchant()).toBe(true);
    expect(await adoptConfiguredMerchant()).toBe(false);
    const merchant: any = await merchantModel.findOne();
    expect(merchant).toMatchObject({ code: "778899", name: "TikMoney" });
    expect(String((await paymentModel.findOne({ refId: "old-1" }))!.merchant!._id)).toBe(String(merchant._id));
    expect((await userModel.findOne({ email: "old@example.com" }))!.merchants!.map(String)).toEqual([String(merchant._id)]);
  });
});
