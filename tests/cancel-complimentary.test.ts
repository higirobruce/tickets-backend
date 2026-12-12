import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import sendMessage from "../services/sms";
import { ticketModel } from "../models/tickets";
import { eventModel } from "../models/events";
import { emailModel } from "../models/emails";
import { api, registerOrganiser, eventBody, dbId, openGates } from "./helpers";
import { mailbox } from "./mailbox";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;
const mail = mailbox();

const envSnap = { ...process.env };
beforeEach(() => { smsMock.mockReset(); mail.reset(); mail.on(); });
afterEach(() => { mail.off(); process.env = { ...envSnap }; });

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** An event with 10 places and five free tickets: three for one guest, two for another. */
async function world() {
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com");
  const event = (await api().post("/events").set(bearer(owner.token))
    .send(eventBody({ packages: [{ title: "VIP", price: 5000, currency: "BIF", capacity: 10 }] }))).body;
  const issue = (email: string, phone: string, quantity: number) =>
    api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token)).send({ email, phone, packageId: event.packages[0]._id, quantity, name: "Guest" });
  await issue("wrong@example.com", "68000111", 3);
  await issue("right@example.com", "68000222", 2);
  const list = async () => (await api().get(`/events/${event._id}/tickets?per=50`).set(bearer(owner.token))).body;
  /** The wrong guest's three tickets first, then the other guest's two. */
  const ids = async () => (await ticketModel.find({ event: dbId(event._id) }).sort({ "buyer.email": -1, number: 1 })).map((t) => String(t._id));
  const cancel = (body: any, token = owner.token) => api().post(`/events/${event._id}/tickets/cancel`).set(bearer(token)).send(body);
  const sold = async () => (await eventModel.findById(dbId(event._id)))!.packages[0].sold;
  return { owner, rival, event, list, ids, cancel, sold };
}

describe("cancelling complimentary tickets", () => {
  it("cancels the chosen ones, gives the places back and stops them counting", async () => {
    const { cancel, ids, sold, owner, event } = await world();
    expect(await sold()).toBe(5);
    const mine = (await ids()).slice(0, 3);
    const res = await cancel({ ids: mine, reason: "Issued to the wrong person" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ cancelled: 3, phones: 1, emails: 1 });
    expect(await sold()).toBe(2);
    const tickets = await ticketModel.find({ _id: { $in: mine } });
    expect(tickets.every((t: any) => t.status === "reversed" && t.cancellation?.reason === "Issued to the wrong person" && t.cancellation?.by)).toBe(true);
    // The other two are untouched.
    expect(await ticketModel.countDocuments({ event: dbId(event._id), status: "reversed" })).toBe(3);
    const dash = (await api().get(`/events/${event._id}/dashboard`).set(bearer(owner.token))).body;
    expect(dash.totals).toMatchObject({ tickets: 2, complimentary: 2 });
  });

  it("turns a cancelled ticket away at the gate and online, saying it was cancelled", async () => {
    const { cancel, ids, owner, event } = await world();
    const [first] = await ids();
    await cancel({ ids: [first], reason: "Issued by mistake" });
    await openGates();
    const code = (await ticketModel.findById(first))!.code!;
    const res = await api().post(`/tickets/scan/${code}`).set(bearer(owner.token));
    expect(res.status).toBe(409);
    expect(res.body.refusal).toBe("reversed");
    expect(res.body.errorMessage).toBe("This ticket was cancelled");
    expect((await api().post(`/events/${event._id}/check`).send({ code })).body.result).toBe("reversed");
  });

  it("tells each holder once, listing the tickets they held, and drops a ticket email still waiting", async () => {
    const { cancel, ids } = await world();
    const all = await ids();
    expect(await emailModel.countDocuments({ kind: "tickets" })).toBeGreaterThan(0);
    const res = await cancel({ ids: all.slice(0, 3), reason: "Issued to the wrong person" });
    expect(res.status).toBe(200);
    expect(await emailModel.countDocuments({ kind: "tickets", to: "wrong@example.com", status: "queued" })).toBe(0);
    await mail.flush();
    const told = mail.sent.filter((m) => /cancelled/i.test(m.subject));
    expect(told).toHaveLength(1);
    expect(told[0].to).toBe("wrong@example.com");
    const sms = smsMock.mock.calls.filter(([, text]) => /cancelled|annulé/i.test(String(text)));
    expect(sms).toHaveLength(1);
    expect(String(sms[0][1])).toMatch(/([A-Z0-9]{4}-[A-Z0-9]{4}(, )?){3}/);
  });

  it("words the message for one ticket or several", async () => {
    const { cancel, ids } = await world();
    const all = await ids();
    await cancel({ ids: [all[4]], reason: "Issued by mistake" });
    await cancel({ ids: all.slice(0, 2), reason: "Issued by mistake" });
    await mail.flush();
    const subjects = mail.sent.filter((m) => /cancelled/i.test(m.subject)).map((m) => m.subject.split(":")[0]).sort();
    expect(subjects).toEqual(["Ticket cancelled", "Tickets cancelled"]);
    const texts = smsMock.mock.calls.map(([, text]) => String(text)).filter((x) => /cancelled|annulé/.test(x));
    expect(texts.some((x) => /: (ticket cancelled|billet annulé)/.test(x))).toBe(true);
    expect(texts.some((x) => /: (tickets cancelled|billets annulés)/.test(x))).toBe(true);
  });

  it("refuses paid tickets, used ones, ones already cancelled and ones of another event, changing nothing", async () => {
    const { cancel, ids, sold, event } = await world();
    const all = await ids();
    await ticketModel.updateOne({ _id: all[0] }, { $set: { status: "consumed" } });
    await ticketModel.updateOne({ _id: all[1] }, { $set: { complimentary: false, payment: { provider: "merchant", amount: 5000, currency: "BIF" } } });
    const used = await cancel({ ids: [all[0], all[2]], reason: "Issued by mistake" });
    expect(used.status).toBe(400);
    expect(used.body.errorMessage).toMatch(/1 of those chosen is not/);
    expect((await cancel({ ids: [all[1]], reason: "Issued by mistake" })).status).toBe(400);
    const other = await ticketModel.create({ number: 9001, code: "OTHER001", qrCode: "x", event: dbId("64b0000000000000000000aa"), complimentary: true });
    expect((await cancel({ ids: [String(other._id)], reason: "Issued by mistake" })).status).toBe(400);
    expect(await ticketModel.countDocuments({ event: dbId(event._id), status: "reversed" })).toBe(0);
    expect(await sold()).toBe(5);
    // Once cancelled, it cannot be cancelled again, and the place is not given back twice.
    expect((await cancel({ ids: [all[2]], reason: "Issued by mistake" })).status).toBe(200);
    expect((await cancel({ ids: [all[2]], reason: "Issued by mistake" })).status).toBe(400);
    expect(await sold()).toBe(4);
  });

  it("asks for tickets and a reason, and is for the event's own people only", async () => {
    const { cancel, ids, rival } = await world();
    const [first] = await ids();
    expect((await cancel({ ids: [], reason: "Issued by mistake" })).status).toBe(400);
    expect((await cancel({ reason: "Issued by mistake" })).status).toBe(400);
    expect((await cancel({ ids: [first], reason: "  no" })).status).toBe(400);
    expect((await cancel({ ids: [first], reason: "Issued by mistake" }, rival.token)).status).toBeGreaterThanOrEqual(403);
    expect((await api().post(`/events/x/tickets/cancel`).send({ ids: [first], reason: "Issued by mistake" })).status).toBe(401);
    expect(await ticketModel.countDocuments({ status: "reversed" })).toBe(0);
  });
});
