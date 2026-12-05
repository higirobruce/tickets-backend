import { describe, it, expect, vi, afterAll, beforeEach } from "vitest";
import { api, registerOrganiser, eventBody, dbId } from "./helpers";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { merchantModel, pointOfSaleModel } from "../models/merchants";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const before = process.env.ONLINE_PAYMENTS;
beforeEach(() => { delete process.env.ONLINE_PAYMENTS; });
afterAll(() => { process.env.ONLINE_PAYMENTS = before; });

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const phone = (n: string) => ({ countryCode: "257", phone: n });

async function seed() {
  const owner = await registerOrganiser("owner@example.com");
  const admin = await registerOrganiser("admin@example.com");
  await userModel.updateOne({ email: "admin@example.com" }, { role: "admin" });
  const adminToken = (await api().post("/users/login").send({ username: "admin@example.com", password: "pw-123456" })).body.token;
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: [{ title: "Regular", price: 5000, currency: "BIF" }] }));
  const { body: other } = await api().post("/events").set(bearer(owner.token)).send({ ...eventBody(), title: "Another night" });
  const [zanzi, kabezi] = await merchantModel.create([{ code: "700001", name: "Zanzi Bar" }, { code: "700002", name: "Kabezi Shop" }]);
  const place = await pointOfSaleModel.create({ name: "Zanzi Bar", address: "Bujumbura, AVE 18" });
  const agent = (email: string, more: any = {}) => userModel.create({
    firstName: email.split("@")[0], email, role: "agent", status: "active", pointOfSale: place._id, merchants: [zanzi._id, kabezi._id],
    events: [dbId(event._id)], phoneNumber: phone("79000001"), ...more,
  });
  const sellers = (e = event) => api().get(`/events/${e._id}/sellers`);
  /** What is listed at the first point of sale called "Zanzi Bar". */
  const atZanzi = async () => (await sellers()).body.points.find((p: any) => p.name === "Zanzi Bar").contacts;
  return { adminToken, event, other, zanzi, kabezi, place, agent, sellers, atZanzi };
}

describe("buying while online payment is off", () => {
  it("is the default: no payment method is offered and nothing can be started", async () => {
    const { event } = await seed();
    expect((await api().get("/selling")).body).toEqual({ online: false, email: false });
    expect((await api().get("/payments/providers")).body).toEqual([]);
    for (const path of ["/payments/start", "/payments/lookup"]) {
      const res = await api().post(path).send({ provider: "mock", eventId: event._id, phone: "79555123" });
      expect(res.status).toBe(403);
      expect(res.body.errorMessage).toMatch(/one of our agents/);
    }
  });

  it("lists the point of sale with its agent's phone and merchants, and never the agent's name", async () => {
    const { agent, sellers } = await seed();
    await agent("aline@example.com", { lastName: "Niyonkuru" });
    const res = await sellers();
    expect(res.body).toEqual({
      online: false,
      points: [{ name: "Zanzi Bar", address: "Bujumbura, AVE 18", contacts: [{ phone: "+25779000001", merchants: ["Kabezi Shop", "Zanzi Bar"] }] }],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/aline|Niyonkuru|example\.com/i);
  });

  it("lists every point of sale, with nothing to call where it has no agent for the event", async () => {
    const { agent, sellers, other } = await seed();
    await pointOfSaleModel.create([
      { name: "10. Kiosk", address: "Ngozi" },
      { name: "9. Corner", address: "Gitega" },
      { name: "Desk without a number", address: "Rumonge" },
    ]);
    const corner = await pointOfSaleModel.findOne({ name: "9. Corner" });
    const quiet = await pointOfSaleModel.findOne({ name: "Desk without a number" });
    await agent("zanzi@example.com");
    await agent("elsewhere@example.com", { pointOfSale: corner!._id, events: [dbId(other._id)] });
    await agent("nophone@example.com", { pointOfSale: quiet!._id, phoneNumber: undefined });
    // Those to call, then those with merchants to pay, then the rest in the order of their numbers
    expect((await sellers()).body.points.map((p: any) => [p.name, p.contacts.map((c: any) => c.phone)])).toEqual([
      ["Zanzi Bar", ["+25779000001"]],
      ["Desk without a number", [null]],
      ["9. Corner", []],
      ["10. Kiosk", []],
    ]);
  });

  it("shows each number at a point of sale with its own merchants", async () => {
    const { agent, zanzi, kabezi, atZanzi } = await seed();
    await agent("one@example.com", { phoneNumber: phone("79000002"), merchants: [kabezi._id] });
    await agent("two@example.com", { phoneNumber: phone("79000001"), merchants: [zanzi._id] });
    // The same number twice is one line, with both agents' merchants
    await agent("shared@example.com", { phoneNumber: phone("79000001"), merchants: [kabezi._id] });
    await agent("nophone@example.com", { phoneNumber: undefined, merchants: [zanzi._id] });
    expect(await atZanzi()).toEqual([
      { phone: "+25779000001", merchants: ["Kabezi Shop", "Zanzi Bar"] },
      { phone: "+25779000002", merchants: ["Kabezi Shop"] },
      { phone: null, merchants: ["Zanzi Bar"] },
    ]);
  });

  it("gives no number of an agent who cannot sell this event", async () => {
    const { agent, atZanzi, other } = await seed();
    await agent("every@example.com", { events: [], allEvents: true });
    await agent("elsewhere@example.com", { events: [dbId(other._id)], phoneNumber: phone("79000002") });
    await agent("gone@example.com", { status: "deactivated", phoneNumber: phone("79000003") });
    await agent("nocodes@example.com", { merchants: [], phoneNumber: phone("79000004") });
    await userModel.create({ firstName: "gate", email: "gate@example.com", role: "staff", status: "active", events: [], allEvents: true, pointOfSale: undefined, phoneNumber: phone("79000009") });
    expect((await atZanzi()).map((c: any) => c.phone)).toEqual(["+25779000001"]);
  });

  it("gives nothing for an event the public cannot see", async () => {
    const { agent, sellers } = await seed();
    await agent("aline@example.com");
    await eventModel.updateOne({ title: "Iwacu Muzika Festival" }, { published: false });
    expect((await sellers()).status).toBe(404);
  });

  it("gives out no numbers once online payment is on, and takes payments again", async () => {
    const { agent, sellers } = await seed();
    await agent("aline@example.com");
    process.env.ONLINE_PAYMENTS = "on";
    expect((await sellers()).body).toEqual({ online: true, points: [] });
    expect((await api().get("/selling")).body).toEqual({ online: true, email: false });
  });

  it("lets an agent still record a payment and send the ticket", async () => {
    const { event, zanzi, agent, adminToken } = await seed();
    await agent("aline@example.com");
    const res = await api().post("/agent/register").set(bearer(adminToken)).send({
      eventId: event._id, packageId: event.packages[0]._id, quantity: 1, phone: "79555123",
      transactionId: "DESK-1", amount: event.packages[0].price, merchantId: String(zanzi._id), buyer: { email: "buyer@example.com" },
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("SUCCESSFUL");
  });
});

describe("agents' phone numbers", () => {
  it("are asked for when an agent is added, and can be changed", async () => {
    const { adminToken, zanzi, place, sellers, event } = await seed();
    const body = { role: "agent", firstName: "New", email: "new@example.com", password: "pw-123456", pointOfSale: String(place._id), merchants: [String(zanzi._id)], events: [event._id] };
    const add = (more: any) => api().post("/users/staff").set(bearer(adminToken)).send({ ...body, ...more });
    expect((await add({})).body.errorMessage).toBe("Enter the agent's phone number");
    expect((await add({ phoneNumber: phone("12") })).status).toBe(400);
    const made = await add({ phoneNumber: phone("79123456") });
    expect(made.status).toBe(201);
    const desk = { pointOfSale: String(place._id), merchants: [String(zanzi._id)] };
    const change = (more: any) => api().put(`/users/staff/${made.body._id}/desk`).set(bearer(adminToken)).send({ ...desk, ...more });
    expect((await change({ phoneNumber: phone("x") })).status).toBe(400);
    expect((await change({ phoneNumber: phone("68111222") })).status).toBe(200);
    expect((await change({})).status).toBe(200);
    expect((await sellers()).body.points[0].contacts[0].phone).toBe("+25768111222");
  });
});
