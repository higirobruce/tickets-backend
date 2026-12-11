import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import sendMessage from "../services/sms";
import { resetProviders } from "../services/providers/registry";
import { paymentModel } from "../models/payments";
import { ticketModel } from "../models/tickets";
import { eventModel } from "../models/events";
import { emailModel } from "../models/emails";
import { userModel } from "../models/users";
import { generateSalt, hashPassword } from "../services/users";
import { looksLikeSameId } from "../services/similarPayments";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, seedDesk, openGates } from "./helpers";
import { mailbox } from "./mailbox";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;
const mail = mailbox();

const envSnap = { ...process.env };
beforeEach(() => {
  smsMock.mockReset();
  process.env.PAYMENT_PROVIDERS = "mock";
  resetProviders();
  mail.reset();
  mail.on();
});
afterEach(() => { mail.off(); process.env = { ...envSnap }; resetProviders(); });

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";
const login = async (email: string) => (await api().post("/users/login").send({ username: email, password: PASSWORD })).body.token as string;

/** An event with 10 places, an agent who sells for it, and an admin. */
async function world() {
  const desk = await seedDesk();
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser();
  const event = (await api().post("/events").set(bearer(owner.token))
    .send(eventBody({ packages: [{ title: "Regular", price: 5000, currency: "BIF", capacity: 10 }] }))).body;
  await api().post("/users/staff").set(bearer(admin.token)).send({ firstName: "Ange", email: "agent@example.com", password: PASSWORD, role: "agent", events: [event._id], ...desk });
  const agent = await login("agent@example.com");
  const register = (over: any = {}) => api().post("/agent/register").set(bearer(agent))
    .send({ eventId: event._id, packageId: event.packages[0]._id, quantity: 4, phone: "68000222", transactionId: "WALK-1", amount: 20000, merchantId: desk.merchants[0], buyer: { name: "Bella", email: "buyer@example.com" }, ...over });
  const done = async (token = admin.token) => (await api().get("/agent/payments?view=done").set(bearer(token))).body;
  /** A confirmed payment for four tickets, and the request that reverses it. */
  const sale = async () => {
    const res = await register();
    expect(res.status).toBe(200);
    const refId: string = (await paymentModel.findOne({ transactionId: "WALK-1" }))!.refId;
    const good = { reason: "Entered twice", checked: true, reference: refId.slice(0, 8), password: PASSWORD };
    const reverse = (over: any = {}, token = admin.token) => api().post(`/agent/payments/${refId}/reverse`).set(bearer(token)).send({ ...good, ...over });
    return { refId, reverse, tickets: await ticketModel.find({ momoRef: refId }) };
  };
  const sold = async () => (await eventModel.findById(dbId(event._id)))!.packages[0].sold;
  const dashboard = async () => (await api().get(`/events/${event._id}/dashboard`).set(bearer(owner.token))).body;
  return { admin, owner, agent, event, register, sale, done, sold, dashboard };
}

describe("reversing a payment", () => {
  it("is for full admins only", async () => {
    const { sale, agent, owner, admin } = await world();
    const { reverse } = await sale();
    expect(agent && owner.token).toBeTruthy();
    expect((await reverse({}, agent)).status).toBe(403);
    expect((await reverse({}, owner.token)).status).toBe(403);
    // A platform user with every right to do with payments is still not a full admin.
    const salt = generateSalt();
    await userModel.create({ firstName: "P", email: "money@example.com", salt, password: hashPassword(PASSWORD, salt), role: "platform", rights: ["desk", "payments.view", "payments.manage"] });
    const money = await login("money@example.com");
    expect(money).toBeTruthy();
    expect((await reverse({}, money)).status).toBe(403);
    expect(await ticketModel.countDocuments({ status: "reversed" })).toBe(0);
    expect((await reverse({}, admin.token)).status).toBe(200);
  });

  it("needs a reason, the tick, the reference and the admin's own password", async () => {
    const { sale } = await world();
    const { reverse, refId } = await sale();
    for (const over of [{ reason: " " }, { checked: false }, { checked: "yes" }, { reference: "00000000" }, { password: "wrong-password" }, { password: undefined }]) {
      const res = await reverse(over);
      expect(res.status, JSON.stringify(over)).toBe(400);
    }
    expect((await paymentModel.findOne({ refId }))!.status).toBe("SUCCESSFUL");
    expect(await ticketModel.countDocuments({ status: "reversed" })).toBe(0);
  });

  it("cancels the tickets, takes the money out of the figures and puts the places back", async () => {
    const { sale, sold, dashboard, done } = await world();
    const { reverse, refId } = await sale();
    expect(await sold()).toBe(4);
    expect((await dashboard()).totals).toMatchObject({ tickets: 4, paid: 4, revenue: [{ currency: "BIF", amount: 20000 }] });

    const res = await reverse();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "REVERSED", tickets: 4, phones: ["+25768000222"], emails: ["buyer@example.com"] });
    expect(await sold()).toBe(0);
    expect(await ticketModel.countDocuments({ momoRef: refId, status: "reversed" })).toBe(4);
    expect((await dashboard()).totals).toMatchObject({ tickets: 0, paid: 0, revenue: [] });

    const list = await done();
    expect(list.payments[0]).toMatchObject({ status: "REVERSED", reversal: { reason: "Entered twice" } });
    expect(list.payments[0].reversal.by).toBeTruthy();
    expect(list.totals).toEqual([]); // nobody's confirmed money any more

    // Once only.
    expect((await reverse()).status).toBe(409);
    expect(await sold()).toBe(0);
    // And asking about it never issues tickets again.
    expect((await api().get(`/payments/${refId}`)).body.status).toBe("FAILED");
    expect(await ticketModel.countDocuments({ momoRef: refId })).toBe(4);
  });

  it("tells the buyer by SMS and email, without promising money back", async () => {
    const { sale } = await world();
    const { reverse } = await sale();
    await mail.flush();
    mail.reset();
    smsMock.mockReset();
    await reverse();
    expect(smsMock).toHaveBeenCalledTimes(1);
    expect(smsMock.mock.calls[0][1]).toMatch(/annulé|reversed/);
    await mail.flush();
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe("buyer@example.com");
    expect(`${mail.sent[0].text}${smsMock.mock.calls[0][1]}`).not.toMatch(/refund|rembours/i);
    expect(await emailModel.countDocuments({ kind: "payment-reversed" })).toBe(1);
  });

  it("lets the same transaction ID be recorded again", async () => {
    const { sale, register, sold } = await world();
    const { reverse } = await sale();
    expect((await register()).status).toBe(409);
    await reverse();
    expect((await register()).status).toBe(200);
    expect(await sold()).toBe(4);
  });

  it("turns the tickets away at the gate, online and from an offline phone, and says why", async () => {
    const { sale, owner, event } = await world();
    const { reverse, tickets } = await sale();
    await reverse();
    await openGates();
    const code = tickets[0].code!;
    for (const res of [
      await api().post(`/tickets/scan/${code}`).set(bearer(owner.token)),
      await api().get(`/tickets/scan/${code}`).set(bearer(owner.token)),
      await api().post(`/tickets/consume/${code}`).set(bearer(owner.token)),
    ]) {
      expect(res.status).toBe(409);
      expect(res.body.refusal).toBe("reversed");
    }
    const sync = await api().post("/tickets/gate-sync").set(bearer(owner.token)).send({ event: event._id, admissions: [{ sid: "a".repeat(20), code }] });
    expect(sync.body.results[0]).toMatchObject({ ok: false, refusal: "reversed" });
    const pack = await api().get(`/tickets/gate-pack?event=${event._id}`).set(bearer(owner.token));
    expect(pack.body.tickets.map((t: any) => t.s)).toEqual(["void", "void", "void", "void"]);
    expect((await api().get(`/tickets/count?event=${event._id}`).set(bearer(owner.token))).body).toMatchObject({ admitted: 0, total: 0 });
    expect((await api().post(`/events/${event._id}/check`).send({ code })).body.result).toBe("reversed");
    expect((await api().get(`/tickets/${code}`)).body.status).toBe("reversed");
  });

  it("never sends a reversed ticket again", async () => {
    const { sale, owner, event } = await world();
    const { reverse, tickets } = await sale();
    await reverse();
    for (const way of ["sms", "email"]) {
      const res = await api().post(`/events/${event._id}/tickets/${tickets[0].code}/${way}`).set(bearer(owner.token)).send({});
      expect(res.status).toBe(409);
    }
  });

  it("is refused once anyone has come in on one of the tickets", async () => {
    const { sale, owner, event, sold } = await world();
    const { reverse, refId, tickets } = await sale();
    await openGates();
    expect((await api().post(`/tickets/scan/${tickets[2].code}`).set(bearer(owner.token))).status).toBe(200);
    const res = await reverse();
    expect(res.status).toBe(409);
    expect(res.body.errorMessage).toMatch(/already entered/);
    expect((await paymentModel.findOne({ refId }))!.status).toBe("SUCCESSFUL");
    expect(await ticketModel.countDocuments({ status: "reversed" })).toBe(0);
    expect(await sold()).toBe(4);
  });
});

describe("warning about a payment that may be recorded already", () => {
  it("knows the same number typed differently", () => {
    expect(looksLikeSameId("T2026121114040", "2026121114040")).toBe(true);
    expect(looksLikeSameId("2026121114040", "20261211140408416944378")).toBe(true);
    expect(looksLikeSameId("26121166072833", "26121166024053")).toBe(false);
    expect(looksLikeSameId("WALK-1", "WALK-12")).toBe(false);
  });

  it("asks before recording one, and records it when the agent says so", async () => {
    const { register } = await world();
    expect((await register({ transactionId: "2026121114040", quantity: 1, amount: 5000 })).status).toBe(200);
    const again = { transactionId: "T2026121114040", quantity: 2, amount: 10000, warnDuplicates: true };
    const asked = await register(again);
    expect(asked.status).toBe(409);
    expect(asked.body.similar).toMatchObject([{ transactionId: "2026121114040", amount: 5000 }]);
    expect((await register({ ...again, confirmDuplicate: true })).status).toBe(200);
  });

  it("asks about the same amount on the same code a moment later", async () => {
    const { register } = await world();
    expect((await register({ transactionId: "AAAA-1111" })).status).toBe(200);
    expect((await register({ transactionId: "BBBB-2222", warnDuplicates: true })).status).toBe(409);
    await paymentModel.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 6 * 60 * 1000) } });
    expect((await register({ transactionId: "BBBB-2222", warnDuplicates: true })).status).toBe(200);
  });

  it("does not hold up a screen that cannot ask, such as an older app", async () => {
    const { register } = await world();
    await register({ transactionId: "AAAA-1111" });
    expect((await register({ transactionId: "BBBB-2222" })).status).toBe(200);
  });
});
