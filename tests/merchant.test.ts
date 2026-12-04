import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import sendMessage from "../services/sms";
import * as ticketService from "../services/tickets";
import { releaseStalePayments } from "../services/payments";
import { resetProviders } from "../services/providers/registry";
import { paymentModel } from "../models/payments";
import { ticketModel } from "../models/tickets";
import { eventModel } from "../models/events";
import { merchantModel } from "../models/merchants";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, seedDesk } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;

const envSnap = { ...process.env };
beforeEach(() => {
  smsMock.mockReset();
  process.env.PAYMENT_PROVIDERS = "mock";
  resetProviders();
});
afterEach(() => { process.env = { ...envSnap }; resetProviders(); });

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";
const login = async (email: string) => (await api().post("/users/login").send({ username: email, password: PASSWORD })).body.token as string;

/** An organiser with two events, an agent on the first one only, and an admin. */
async function world(capacity = 10) {
  const desk = await seedDesk();
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser();
  const make = async (title: string) => (await api().post("/events").set(bearer(owner.token))
    .send(eventBody({ title, packages: [{ title: "Regular", price: 5000, currency: "BIF", capacity }] }))).body;
  const event = await make("Mine");
  const other = await make("Other");
  const addAgent = async (email: string, events: string[], firstName = "Ange") => {
    const res = await api().post("/users/staff").set(bearer(admin.token)).send({ firstName, email, password: PASSWORD, role: "agent", events, ...desk });
    return { id: res.body._id as string, token: await login(email) };
  };
  const agent = await addAgent("agent@example.com", [event._id]);
  const submit = (over: any = {}, on = event) => api().post("/payments/start")
    .send({ provider: "merchant", eventId: on._id, packageId: on.packages[0]._id, quantity: 1, phone: "79000111", transactionId: "TX-1001", ...over });
  const approve = (refId: string, amount: any = 5000, token = agent.token) => api().post(`/agent/payments/${refId}/approve`).set(bearer(token)).send({ amount });
  const reject = (refId: string, token = agent.token, reason?: string) => api().post(`/agent/payments/${refId}/reject`).set(bearer(token)).send({ reason });
  const queue = async (token = agent.token, view = "waiting") => (await api().get(`/agent/payments?view=${view}`).set(bearer(token))).body;
  const register = (over: any = {}, token = agent.token, on = event) => api().post("/agent/register").set(bearer(token))
    .send({ eventId: on._id, packageId: on.packages[0]._id, quantity: 1, phone: "68000222", transactionId: "WALK-1", amount: 5000, merchantId: desk.merchants[0], buyer: { email: "buyer@example.com" }, ...over });
  const sold = async (on = event) => (await eventModel.findById(dbId(on._id)))!.packages[0].sold;
  return { admin, owner, event, other, agent, addAgent, submit, approve, reject, queue, register, sold };
}

describe("offering the merchant code", () => {
  it("appears with the merchants and steps only while there is a merchant", async () => {
    expect((await api().get("/payments/providers")).body.map((p: any) => p.id)).toEqual(["mock"]);
    await seedDesk();
    const res = (await api().get("/payments/providers")).body;
    expect(res.map((p: any) => p.id)).toEqual(["mock", "merchant"]);
    expect(res[1]).toMatchObject({ label: "TikMoney Merchant code", note: "for all telecoms", currencies: ["BIF"], merchants: [{ code: "778899", name: "Merchant 778899" }] });
    expect(res[1].instructions.steps.join(" ")).toContain("{code}");
    process.env.TIKMONEY_MERCHANT_STEPS = "Dial *123# | Pay {amount} to {code} ";
    resetProviders();
    expect((await api().get("/payments/providers")).body[1].instructions.steps).toEqual(["Dial *123#", "Pay {amount} to {code}"]);
  });

  it("cannot be used once there is no merchant", async () => {
    const w = await world();
    await merchantModel.deleteMany({});
    expect((await w.submit()).status).toBe(400);
  });
});

describe("a buyer sends their transaction ID", () => {
  it("holds the seats and waits: no ticket and no message yet", async () => {
    const w = await world();
    const res = await w.submit({ quantity: 2, transactionId: "  tx 1001 ", buyer: { name: "Aline" } });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe("PENDING");
    expect(await w.sold()).toBe(2);
    expect(await ticketModel.countDocuments()).toBe(0);
    expect(smsMock).not.toHaveBeenCalled();
    expect((await api().get(`/payments/${res.body.refId}`)).body.status).toBe("PENDING");
    const [row] = (await w.queue()).payments;
    expect(row).toMatchObject({ transactionId: "TX1001", amount: 10000, currency: "BIF", phone: "25779000111", quantity: 2, package: "Regular", buyer: "Aline", event: { title: "Mine" }, direct: false });
  });

  it.each([
    ["no ID", { transactionId: undefined }],
    ["an empty ID", { transactionId: "   " }],
    ["a too short ID", { transactionId: "ab1" }],
    ["odd characters", { transactionId: "TX<script>" }],
    ["an object instead of text", { transactionId: { $ne: null } }],
    ["a bad phone", { phone: "123" }],
  ])("is refused with %s, holding nothing", async (_name, over) => {
    const w = await world();
    expect((await w.submit(over)).status).toBe(400);
    expect(await w.sold()).toBe(0);
    expect(await paymentModel.countDocuments()).toBe(0);
  });

  it("each transaction ID works once, across events and however it is typed", async () => {
    const w = await world();
    expect((await w.submit()).status).toBe(202);
    for (const [id, on] of [["TX-1001", w.event], ["tx-1001", w.event], [" Tx - 1001 ", w.other]] as const) {
      const again = await w.submit({ transactionId: id, phone: "68111222" }, on);
      expect(again.status).toBe(409);
      expect(again.body.errorMessage).toMatch(/already been used/);
    }
    expect(await w.sold()).toBe(1);
    expect(await w.sold(w.other)).toBe(0);
  });

  it("two people sending the same ID at once: only one gets in, and no seat is lost", async () => {
    const w = await world();
    const results = await Promise.all(["79000001", "79000002", "79000003", "79000004"].map((phone) => w.submit({ phone, transactionId: "SAME-ID" })));
    expect(results.map((r) => r.status).sort()).toEqual([202, 409, 409, 409]);
    expect(await w.sold()).toBe(1);
    expect(await paymentModel.countDocuments()).toBe(1);
  });

  it("one phone cannot pile up waiting payments", async () => {
    const w = await world();
    for (let i = 1; i <= 3; i++) expect((await w.submit({ transactionId: `ID-${i}000` })).status).toBe(202);
    expect((await w.submit({ transactionId: "ID-4000" })).status).toBe(429);
    expect((await w.submit({ transactionId: "ID-4000", phone: "68111222" })).status).toBe(202);
    expect((await w.submit({ transactionId: "ID-5000" }, w.other)).status).toBe(202);
  });

  it("follows the sale rules: sold out, and events that are closed", async () => {
    const w = await world(1);
    await w.submit();
    expect((await w.submit({ transactionId: "TX-2002", phone: "68111222" })).status).toBe(409);
    await eventModel.updateOne({ _id: dbId(w.other._id) }, { $set: { status: "cancelled" } });
    expect((await w.submit({ transactionId: "TX-3003" }, w.other)).body.errorMessage).toMatch(/cancelled/);
  });

  it("keeps waiting however long it takes: it is never expired on its own", async () => {
    const w = await world();
    const { body } = await w.submit();
    await paymentModel.collection.updateOne({ refId: body.refId }, { $set: { createdAt: new Date(Date.now() - 48 * 3600e3) } });
    expect(await releaseStalePayments({ awaitVerify: true })).toBe(0);
    expect((await api().get(`/payments/${body.refId}`)).body.status).toBe("PENDING");
    expect(await w.sold()).toBe(1);
  });

  it("cannot approve itself or be marked as an agent's entry", async () => {
    const w = await world();
    const res = await w.submit({ direct: true, decision: "approve", amount: 5000, receivedAmount: 5000 });
    expect(res.status).toBe(202);
    const saved: any = await paymentModel.findOne();
    expect(saved.direct).toBe(false);
    expect(saved.decision).toBeUndefined();
    expect((await w.approve(res.body.refId, 5000, w.owner.token)).status).toBe(403);
    expect((await api().post(`/agent/payments/${res.body.refId}/approve`).send({ amount: 5000 })).status).toBe(401);
  });
});

describe("an agent decides", () => {
  it("approving needs exactly the amount due", async () => {
    const w = await world();
    const { body } = await w.submit({ quantity: 2 });
    for (const amount of [5000, 9999, 10001, 0, -10000, "", null, "ten thousand", undefined]) {
      const res = await w.approve(body.refId, amount);
      expect([String(amount), res.status]).toEqual([String(amount), 400]);
      expect(res.body.errorMessage).toMatch(/exactly 10,000 BIF/);
    }
    expect(await ticketModel.countDocuments()).toBe(0);
    expect((await w.approve(body.refId, "10000")).status).toBe(200);
  });

  it("issues the tickets, sends them by SMS, and records who and when", async () => {
    const w = await world();
    const { body } = await w.submit({ quantity: 2 });
    const res = await w.approve(body.refId, 10000);
    expect(res.status).toBe(200);
    expect(res.body.tickets).toHaveLength(2);
    expect(smsMock).toHaveBeenCalledTimes(2);
    expect(smsMock.mock.calls[0][0]).toBe("+25779000111");
    const ticket: any = await ticketModel.findOne();
    expect(ticket.payment).toMatchObject({ provider: "merchant", ref: "TX-1001", amount: 5000, currency: "BIF", phone: "25779000111" });
    expect(await w.sold()).toBe(2);
    const buyer = await api().get(`/payments/${body.refId}`);
    expect(buyer.body.status).toBe("SUCCESSFUL");
    expect(buyer.body.tickets).toHaveLength(2);
    const [done] = (await w.queue(w.agent.token, "done")).payments;
    expect(done).toMatchObject({ status: "SUCCESSFUL", decidedBy: "Ange", direct: false });
    expect(done.decidedAt).toBeDefined();
    expect(done.tickets).toHaveLength(2);
    expect((await w.queue()).payments).toEqual([]);
    const dash = await api().get(`/events/${w.event._id}/dashboard`).set(bearer(w.owner.token));
    expect(dash.body.totals.revenue).toEqual([{ currency: "BIF", amount: 10000, tickets: 2 }]);
  });

  it("decides each payment once only, even when two press at the same moment", async () => {
    const w = await world();
    const { body } = await w.submit();
    const both = await Promise.all([w.approve(body.refId), w.approve(body.refId, 5000, w.admin.token)]);
    expect(both.every((r) => [200, 409].includes(r.status))).toBe(true);
    expect(await ticketModel.countDocuments()).toBe(1);
    expect((await w.reject(body.refId)).status).toBe(409);
    expect((await w.approve(body.refId)).status).toBe(409);
    expect(await ticketModel.countDocuments()).toBe(1);
  });

  it("approve against reject at the same moment ends one way only", async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) {
      const { body } = await w.submit({ transactionId: `RACE-${i}`, phone: `6800000${i}` });
      const [a, r] = await Promise.all([w.approve(body.refId), w.reject(body.refId, w.admin.token)]);
      expect([a.status, r.status].sort()).toEqual([200, 409]);
      const saved: any = await paymentModel.findOne({ refId: body.refId });
      expect(await ticketModel.countDocuments({ momoRef: body.refId })).toBe(saved.status === "SUCCESSFUL" ? 1 : 0);
    }
    expect(await w.sold()).toBe(await ticketModel.countDocuments());
  });

  it("rejecting frees the seats, tells the buyer, and lets the ID be sent again", async () => {
    const w = await world(1);
    const { body } = await w.submit();
    const res = await w.reject(body.refId, w.agent.token, "No such transaction");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "FAILED", reason: "No such transaction" });
    expect(await w.sold()).toBe(0);
    expect(await ticketModel.countDocuments()).toBe(0);
    expect(smsMock).toHaveBeenCalledTimes(1);
    expect(smsMock.mock.calls[0][1]).toContain("TX-1001");
    const buyer = await api().get(`/payments/${body.refId}`);
    expect(buyer.body).toMatchObject({ status: "FAILED", reason: "No such transaction" });
    expect((await w.approve(body.refId)).status).toBe(409);
    expect((await w.reject(body.refId)).status).toBe(409);
    expect(await w.sold()).toBe(0);
    expect((await w.submit()).status).toBe(202); // the same ID, typed correctly this time
  });

  it("can still approve a payment sent before the event closed", async () => {
    const w = await world();
    const { body } = await w.submit();
    await eventModel.updateOne({ _id: dbId(w.event._id) }, { $set: { date: new Date(Date.now() - 9e6), endDate: new Date(Date.now() - 1000) } });
    expect((await w.approve(body.refId)).status).toBe(200);
    expect(await ticketModel.countDocuments()).toBe(1);
  });

  it("finishes an approval whose tickets failed to issue, without allowing a rejection", async () => {
    const w = await world();
    const { body } = await w.submit();
    const spy = vi.spyOn(ticketService, "issueTickets").mockRejectedValueOnce(new Error("QR down"));
    expect((await w.approve(body.refId)).status).toBe(500);
    spy.mockRestore();
    expect((await w.reject(body.refId)).status).toBe(409);
    expect((await w.queue()).payments[0].issueError).toContain("QR down");
    const retry = await api().get(`/payments/${body.refId}`); // the buyer's page asking again is enough
    expect(retry.body.status).toBe("SUCCESSFUL");
    expect(await ticketModel.countDocuments()).toBe(1);
    expect(await w.sold()).toBe(1);
  });

  it("an admin releasing a stuck payment frees its seats and its ID", async () => {
    const w = await world();
    const { body } = await w.submit();
    expect((await api().post(`/admin/payments/${body.refId}/release`).set(bearer(w.admin.token))).status).toBe(200);
    expect(await w.sold()).toBe(0);
    expect((await w.approve(body.refId)).status).toBe(409);
    expect((await w.submit()).status).toBe(202);
  });
});

describe("agents work only on their assigned events", () => {
  it("see and decide nothing on other events", async () => {
    const w = await world();
    const mine = (await w.submit()).body.refId;
    const theirs = (await w.submit({ transactionId: "TX-9009" }, w.other)).body.refId;
    expect((await w.queue()).payments.map((p: any) => p.refId)).toEqual([mine]);
    expect((await w.queue(w.admin.token)).payments.map((p: any) => p.refId)).toEqual([mine, theirs]);
    for (const res of [await w.approve(theirs), await w.reject(theirs), await w.register({}, w.agent.token, w.other)]) expect(res.status).toBe(403);
    expect(await ticketModel.countDocuments()).toBe(0);
    await api().put(`/users/staff/${w.agent.id}/events`).set(bearer(w.admin.token)).send({ events: [w.other._id] });
    expect((await w.approve(mine)).status).toBe(403);
    expect((await w.approve(theirs)).status).toBe(200);
  });

  it("an agent with no events sees an empty queue", async () => {
    const w = await world();
    await w.submit();
    const idle = await w.addAgent("idle@example.com", []);
    expect((await w.queue(idle.token)).payments).toEqual([]);
    expect((await w.queue(idle.token, "done")).payments).toEqual([]);
  });

  it("have no other powers", async () => {
    const w = await world();
    const { body } = await w.submit();
    await w.approve(body.refId);
    const ticket: any = await ticketModel.findOne();
    const t = bearer(w.agent.token);
    const forbidden = [
      api().post(`/tickets/scan/${ticket.code}`).set(t), api().post(`/tickets/consume/${ticket.code}`).set(t),
      api().get("/tickets").set(t), api().get("/tickets/summary").set(t),
      api().post("/events").set(t).send(eventBody()), api().put(`/events/${w.event._id}`).set(t).send({ title: "x" }),
      api().get(`/events/${w.event._id}/dashboard`).set(t), api().get(`/events/${w.event._id}/attendees.csv`).set(t),
      api().post(`/events/${w.event._id}/complimentary`).set(t).send({ packageId: w.event.packages[0]._id }),
      api().post(`/events/${w.event._id}/broadcast`).set(t).send({ message: "hi" }),
      api().post(`/events/${w.event._id}/status`).set(t).send({ action: "cancel" }),
      api().post("/uploads/posters").set(t), api().get("/admin/overview").set(t), api().get("/admin/payments").set(t),
    ];
    expect((await Promise.all(forbidden)).map((r) => r.status)).toEqual(forbidden.map(() => 403));
    expect((await api().get("/events/mine").set(t)).body).toEqual([]);
  });

  it("organisers and gate staff cannot reach the agent desk", async () => {
    const w = await world();
    await api().post("/users/staff").set(bearer(w.owner.token)).send({ firstName: "G", email: "g@example.com", password: PASSWORD, events: [w.event._id] });
    for (const token of [w.owner.token, await login("g@example.com")]) {
      expect((await api().get("/agent/payments").set(bearer(token))).status).toBe(403);
      expect((await w.register({}, token)).status).toBe(403);
    }
  });

  it("a deactivated agent loses access at once", async () => {
    const w = await world();
    await api().put(`/admin/users/${w.agent.id}/status`).set(bearer(w.admin.token)).send({ status: "deactivated" });
    expect((await api().get("/agent/payments").set(bearer(w.agent.token))).status).toBe(401);
  });
});

describe("an agent registers a buyer who called or came in", () => {
  it("records, issues and sends in one step", async () => {
    const w = await world();
    const res = await w.register({ quantity: 3, amount: 15000, buyer: { name: "Eric", email: "eric@example.com" } });
    expect(res.status).toBe(200);
    expect(res.body.tickets).toHaveLength(3);
    expect(smsMock).toHaveBeenCalledTimes(3);
    expect(smsMock.mock.calls[0][0]).toBe("+25768000222");
    const [done] = (await w.queue(w.agent.token, "done")).payments;
    expect(done).toMatchObject({ direct: true, decidedBy: "Ange", transactionId: "WALK-1", amount: 15000, buyer: "Eric" });
  });

  it("needs an email address for the tickets", async () => {
    const w = await world();
    for (const buyer of [undefined, { name: "Eric" }, { email: "" }, { email: "eric@nowhere" }]) {
      const res = await w.register({ buyer });
      expect(res.status, JSON.stringify(buyer)).toBe(400);
      expect(res.body.errorMessage).toMatch(/email/i);
    }
    expect(await w.sold()).toBe(0);
    expect(smsMock).not.toHaveBeenCalled();
  });

  it("leaves nothing behind when refused", async () => {
    const w = await world(2);
    await w.submit();
    const cases: [any, number][] = [
      [{ amount: 4000 }, 400], [{ amount: undefined }, 400], [{ transactionId: "" }, 400], [{ phone: "1" }, 400],
      [{ transactionId: "TX-1001" }, 409], [{ quantity: 2, amount: 10000 }, 409], [{ packageId: "5f0000000000000000000001" }, 400],
    ];
    for (const [over, status] of cases) expect([JSON.stringify(over), (await w.register(over)).status]).toEqual([JSON.stringify(over), status]);
    await eventModel.updateOne({ _id: dbId(w.event._id) }, { $set: { status: "postponed" } });
    expect((await w.register()).status).toBe(400);
    expect(await paymentModel.countDocuments()).toBe(1);
    expect(await ticketModel.countDocuments()).toBe(0);
    expect(await w.sold()).toBe(1);
  });

  it("is not held back by the buyer's own waiting payments", async () => {
    const w = await world();
    for (let i = 1; i <= 3; i++) await w.submit({ transactionId: `ID-${i}000`, phone: "68000222" });
    expect((await w.register()).status).toBe(200);
  });

  it("totals each person's confirmations; an agent sees only their own", async () => {
    const w = await world();
    const second = await w.addAgent("bella@example.com", [w.event._id], "Bella");
    await w.register();
    await w.register({ transactionId: "B-100", quantity: 2, amount: 10000 }, second.token);
    const { body } = await w.submit({ transactionId: "B-200" });
    await w.approve(body.refId, 5000, second.token);
    const rejected = await w.submit({ transactionId: "B-300" });
    await w.reject(rejected.body.refId, second.token);
    expect((await w.queue(w.admin.token, "done")).totals).toEqual([
      { name: "Ange", currency: "BIF", payments: 1, direct: 1, amount: 5000 },
      { name: "Bella", currency: "BIF", payments: 2, direct: 1, amount: 15000 },
    ]);
    expect((await w.queue(second.token, "done")).totals).toEqual([{ name: "Bella", currency: "BIF", payments: 2, direct: 1, amount: 15000 }]);
    expect((await w.queue(w.admin.token, "done")).payments).toHaveLength(4);
  });

  it("never sends a database id", async () => {
    const w = await world();
    await w.register();
    await w.submit();
    const everything = JSON.stringify([await w.queue(w.admin.token), await w.queue(w.admin.token, "done"), (await api().get("/users/staff").set(bearer(w.admin.token))).body]);
    expect(everything).not.toMatch(/"[0-9a-f]{24}"/);
  });
});
