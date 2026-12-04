import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetProviders } from "../services/providers/registry";
import { eventModel } from "../models/events";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, seedDesk } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const envSnap = { ...process.env };
beforeEach(() => {
  process.env.PAYMENT_PROVIDERS = "mock";
  resetProviders();
});
afterEach(() => { process.env = { ...envSnap }; resetProviders(); });

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** An event with two packages, neither with a limit. */
async function world() {
  await seedDesk();
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser();
  const event = (await api().post("/events").set(bearer(owner.token)).send(eventBody({
    packages: [{ title: "Regular", price: 5000, currency: "BIF" }, { title: "VIP", price: 20000, currency: "BIF" }],
  }))).body;
  const [regular, vip] = event.packages;
  const buy = (quantity: number, pkg = regular) => api().post("/payments/start")
    .send({ provider: "mock", eventId: event._id, packageId: pkg._id, quantity, phone: "79000111" });
  /** A merchant code payment, which waits until an agent or admin decides it. */
  const claim = (quantity: number, transactionId: string) => api().post("/payments/start")
    .send({ provider: "merchant", eventId: event._id, packageId: regular._id, quantity, phone: "79000222", transactionId });
  const decide = (refId: string, decision: "approve" | "reject", amount = 0) =>
    api().post(`/agent/payments/${refId}/${decision}`).set(bearer(admin.token)).send({ amount });
  const free = (quantity: number) => api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token)).send({ email: "guest@example.com", packageId: regular._id, quantity });
  /** Saves the packages as the edit screen does, with this limit on Regular. */
  const limit = (capacity: number | null, title = "Regular") => api().put(`/events/${event._id}`).set(bearer(owner.token))
    .send({ packages: [{ _id: regular._id, title, price: 5000, currency: "BIF", capacity }, { _id: vip._id, title: "VIP", price: 20000, currency: "BIF", capacity: null }] });
  const sold = async () => (await eventModel.findById(dbId(event._id)))!.packages[0].sold;
  return { buy, claim, decide, free, limit, sold, vip };
}

describe("giving a limit to a package that had none", () => {
  it("counts the tickets already sold and given free, and only this package's", async () => {
    const w = await world();
    expect((await w.buy(3)).status).toBe(200);
    expect((await w.free(2)).status).toBe(201);
    expect((await w.buy(4, w.vip)).status).toBe(200);

    const low = await w.limit(4);
    expect(low.status).toBe(400);
    expect(low.body.errorMessage).toMatch(/already has 5 tickets/);

    const res = await w.limit(7);
    expect(res.status).toBe(200);
    expect(res.body.packages[0]).toMatchObject({ capacity: 7, sold: 5 });
    const over = await w.buy(3);
    expect(over.status).toBe(409);
    expect(over.body.remaining).toBe(2);
    expect((await w.buy(2)).status).toBe(200);
  });

  it("holds the seats of payments still waiting, and gives them back if one is rejected", async () => {
    const w = await world();
    const first = await w.claim(2, "TX-0001");
    const second = await w.claim(3, "TX-0002");
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);

    expect((await w.limit(4)).status).toBe(400);
    expect((await w.limit(6)).status).toBe(200);
    expect(await w.sold()).toBe(5);

    expect((await w.decide(first.body.refId, "approve", 10000)).status).toBe(200);
    expect(await w.sold()).toBe(5); // not counted a second time when the tickets are issued
    expect((await w.decide(second.body.refId, "reject")).status).toBe(200);
    expect(await w.sold()).toBe(2);
  });

  it("counts again when a limit is removed and put back", async () => {
    const w = await world();
    expect((await w.limit(10)).status).toBe(200);
    await w.buy(2);
    expect((await w.limit(null)).status).toBe(200);
    await w.buy(3);
    expect((await w.limit(10)).status).toBe(200);
    expect(await w.sold()).toBe(5);
  });

  it("still counts them when the package is renamed in the same edit", async () => {
    const w = await world();
    await w.buy(3);
    expect((await w.limit(5, "Standard")).status).toBe(200);
    expect(await w.sold()).toBe(3);
  });
});
