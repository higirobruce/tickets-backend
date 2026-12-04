import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import sendMessage from "../services/sms";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, seedDesk } from "./helpers";
import { ticketModel } from "../models/tickets";
import { paymentModel } from "../models/payments";
import { eventModel } from "../models/events";
import { resetProviders } from "../services/providers/registry";
import { resetSmsRoutes } from "../services/sms/routes";
import { maskedPhone } from "../services/payments";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const env = { ...process.env };

beforeAll(() => { process.env.PAYMENTS_MODE = "mock"; process.env.PAYMENT_PROVIDERS = "mock,merchant"; resetProviders(); });
afterAll(() => { process.env = { ...env }; resetProviders(); resetSmsRoutes(); });
beforeEach(() => { smsMock.mockReset(); });

async function world() {
  await seedDesk();
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Buja Fest", packages: [{ title: "VIP", price: 5000, currency: "BIF" }] }));
  const buy = (body: any = {}) => api().post("/payments/start").send({ provider: "mock", eventId: event._id, packageId: event.packages[0]._id, quantity: 1, phone: "79123456", ...body });
  return { admin, owner, rival, event, buy };
}

describe("paying with one number, sending the tickets to another", () => {
  it("sends every ticket's SMS to the other number, and the payment stays with the payer", async () => {
    const w = await world();
    const { refId } = (await w.buy({ quantity: 3, ticketPhone: "68000222" })).body;
    const done = await api().get(`/payments/${refId}`);
    expect(done.body.tickets).toHaveLength(3);
    expect(done.body.sentTo).toBe("+257 68••••22");
    expect(smsMock).toHaveBeenCalledTimes(3);
    for (const [to] of smsMock.mock.calls) expect(to).toBe("+25768000222");
    const payment: any = await paymentModel.findOne({ refId });
    expect(payment).toMatchObject({ phone: "25779123456", ticketPhone: "25768000222" });
    for (const t of await ticketModel.find()) {
      expect(t.phone).toBe("25768000222");
      expect(t.payment!.phone).toBe("25779123456"); // who paid is still on the record
    }
  });

  it("is polled again without the SMS going out twice", async () => {
    const w = await world();
    const { refId } = (await w.buy({ ticketPhone: "68000222" })).body;
    await api().get(`/payments/${refId}`);
    await api().get(`/payments/${refId}`);
    expect(smsMock).toHaveBeenCalledTimes(1);
  });

  it("without another number, the tickets go to the payer as before, and the buyer is told where", async () => {
    const w = await world();
    const { refId } = (await w.buy()).body;
    const done = await api().get(`/payments/${refId}`);
    expect(done.body.sentTo).toBe("+257 79••••56");
    expect(smsMock.mock.calls[0][0]).toBe("+25779123456");
    expect((await paymentModel.findOne({ refId }))!.ticketPhone).toBeUndefined();
  });

  it("treats the same number typed twice as no other number", async () => {
    const w = await world();
    const { refId } = (await w.buy({ ticketPhone: "79123456" })).body;
    await api().get(`/payments/${refId}`);
    expect((await paymentModel.findOne({ refId }))!.ticketPhone).toBeUndefined();
    expect(smsMock.mock.calls[0][0]).toBe("+25779123456");
    for (const empty of ["", null, undefined]) expect((await w.buy({ ticketPhone: empty })).status).toBe(200);
  });

  it("refuses a number that is not a Burundi mobile, before any payment starts", async () => {
    const w = await world();
    for (const bad of ["12345678", "7912345", "abc", "+25768000222", 68000222, ["68000222"]]) {
      const res = await w.buy({ ticketPhone: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(res.body.errorMessage).toMatch(/Number for the tickets: 8 digits starting with 6 or 7/);
    }
    expect(await paymentModel.countDocuments()).toBe(0);
    expect(await eventModel.countDocuments()).toBe(1);
  });

  it("works for a merchant code payment: the agent's confirmation sends the tickets to the other number", async () => {
    const w = await world();
    const res = await api().post("/payments/start").send({ provider: "merchant", eventId: w.event._id, packageId: w.event.packages[0]._id, quantity: 2, phone: "79123456", ticketPhone: "68000222", transactionId: "MP100ABC" });
    expect(res.status).toBe(202);
    const agentSees = await api().get("/agent/payments").set(bearer(w.admin.token));
    expect(agentSees.body.payments[0]).toMatchObject({ phone: "25779123456", ticketPhone: "25768000222" });
    const ok = await api().post(`/agent/payments/${res.body.refId}/approve`).set(bearer(w.admin.token)).send({ amount: 10000 });
    expect(ok.status).toBe(200);
    expect(smsMock).toHaveBeenCalledTimes(2);
    for (const [to] of smsMock.mock.calls) expect(to).toBe("+25768000222");
  });

  it("masks a phone number by hiding its middle", () => {
    expect(maskedPhone("25779123456")).toBe("+257 79••••56");
    expect(maskedPhone("+25768000222")).toBe("+257 68••••22");
    expect(maskedPhone("123")).toBeUndefined();
    expect(maskedPhone(undefined)).toBeUndefined();
  });
});

describe("sending the tickets to a number in another country", () => {
  const routes = (value: string | null) => {
    if (value === null) delete process.env.SMS_ROUTES; else Object.assign(process.env, { SMS_ROUTES: value, SMS_257_PROVIDER: "log", SMS_250_PROVIDER: "log" });
    resetSmsRoutes();
  };

  it("lists the countries the server can text, for the forms", async () => {
    routes(null);
    expect((await api().get("/payments/countries")).body).toEqual({ countries: ["257"] });
    routes("257,250");
    try {
      expect((await api().get("/payments/countries")).body).toEqual({ countries: ["257", "250"] });
      // Set up for Rwanda only, the forms still start on Burundi.
      routes("250");
      expect((await api().get("/payments/countries")).body).toEqual({ countries: ["257", "250"] });
    } finally { routes(null); }
  });

  it("sends every ticket's SMS to a Rwandan number when the server has a route for Rwanda", async () => {
    const w = await world();
    routes("257,250");
    try {
      const { refId } = (await w.buy({ quantity: 2, ticketPhone: "788123456", ticketCountry: "250" })).body;
      const done = await api().get(`/payments/${refId}`);
      expect(done.body.tickets).toHaveLength(2);
      expect(done.body.sentTo).toBe("+250 78••••56");
      for (const [to] of smsMock.mock.calls) expect(to).toBe("+250788123456");
      expect((await paymentModel.findOne({ refId }))).toMatchObject({ phone: "25779123456", ticketPhone: "250788123456" });
    } finally { routes(null); }
  });

  it("refuses a country with no SMS route, and a number that is not a mobile of that country", async () => {
    const w = await world();
    routes(null);
    const none = await w.buy({ ticketPhone: "788123456", ticketCountry: "250" });
    expect(none.status).toBe(400);
    expect(none.body.errorMessage).toMatch(/cannot send tickets by SMS to \+250/);
    routes("257,250");
    try {
      for (const bad of ["68000222", "78812345", "6881234567", "abc"]) {
        const res = await w.buy({ ticketPhone: bad, ticketCountry: "250" });
        expect(res.status, bad).toBe(400);
        expect(res.body.errorMessage).toMatch(/9 digits starting with 7/);
      }
      // The payment method's own country still follows its own rule.
      expect((await w.buy({ ticketPhone: "788123456", ticketCountry: "257" })).status).toBe(400);
      expect((await w.buy({ ticketPhone: "68000222", ticketCountry: "257" })).status).toBe(200);
    } finally { routes(null); }
    expect(await paymentModel.countDocuments()).toBe(1);
  });
});

describe("sending a ticket's SMS again", () => {
  async function bought(w: any, body: any = {}) {
    const { refId } = (await w.buy(body)).body;
    const [ticket]: any[] = (await api().get(`/payments/${refId}`)).body.tickets;
    smsMock.mockReset();
    return ticket;
  }
  const resend = (w: any, ticket: any, token: string, body: any = {}) => api().post(`/events/${w.event._id}/tickets/${ticket.code}/sms`).set(bearer(token)).send(body);

  it("goes again to the number the ticket has, with the same text and link", async () => {
    const w = await world();
    const ticket = await bought(w);
    const first = (await api().get(`/events/${w.event._id}/tickets/${ticket.code}/sms`).set(bearer(w.owner.token))).body;
    const res = await resend(w, ticket, w.owner.token);
    expect(res.status).toBe(200);
    expect(smsMock).toHaveBeenCalledTimes(1);
    expect(smsMock.mock.calls[0][0]).toBe("+25779123456");
    expect(smsMock.mock.calls[0][1]).toBe(first.text);
    expect(res.body).toMatchObject({ resends: 1, to: "+25779123456", sent: true });
  });

  it("goes to a corrected number, which then becomes the ticket's", async () => {
    const w = await world();
    const ticket = await bought(w);
    const res = await resend(w, ticket, w.owner.token, { phone: "  68 000 222 " });
    expect(res.status).toBe(200);
    expect(smsMock.mock.calls[0][0]).toBe("+25768000222");
    expect((await ticketModel.findOne())!.phone).toBe("25768000222");
    expect((await ticketModel.findOne())!.payment!.phone).toBe("25779123456"); // the payer is not rewritten
    const again = await api().get(`/events/${w.event._id}/tickets/${ticket.code}/sms`).set(bearer(w.owner.token));
    expect(again.body).toMatchObject({ to: "+25768000222", resends: 1 });
    await resend(w, ticket, w.owner.token, { phone: "+257 68 000 333" });
    expect(smsMock.mock.calls[1][0]).toBe("+25768000333");
  });

  it("refuses a number that cannot be one, and an empty ticket with no number to use", async () => {
    const w = await world();
    const ticket = await bought(w);
    for (const bad of ["12", "abc", "1234567"]) expect((await resend(w, ticket, w.owner.token, { phone: bad })).status, bad).toBe(400);
    const [free]: any = (await api().post(`/events/${w.event._id}/complimentary`).set(bearer(w.owner.token)).send({ email: "guest@example.com", packageId: w.event.packages[0]._id, quantity: 1, name: "Press" })).body;
    const none = await resend(w, free, w.owner.token);
    expect(none.status).toBe(400);
    expect(none.body.errorMessage).toMatch(/no phone number/);
    expect((await resend(w, free, w.owner.token, { phone: "79000999" })).status).toBe(200);
    expect(smsMock).toHaveBeenCalledTimes(1);
  });

  it("is limited to five sends for a ticket", async () => {
    const w = await world();
    const ticket = await bought(w);
    for (let i = 0; i < 5; i++) expect((await resend(w, ticket, w.owner.token)).status).toBe(200);
    const sixth = await resend(w, ticket, w.owner.token);
    expect(sixth.status).toBe(409);
    expect(sixth.body.errorMessage).toMatch(/5 times/);
    expect(smsMock).toHaveBeenCalledTimes(5);
  });

  it("is for the event's organiser and admins, for this event's tickets only", async () => {
    const w = await world();
    const ticket = await bought(w);
    expect((await api().post(`/events/${w.event._id}/tickets/${ticket.code}/sms`).send({})).status).toBe(401);
    expect((await resend(w, ticket, w.rival.token)).status).toBe(403);
    expect((await resend(w, ticket, w.admin.token)).status).toBe(200);
    const { body: other } = await api().post("/events").set(bearer(w.owner.token)).send(eventBody({ title: "Elsewhere" }));
    expect((await api().post(`/events/${other._id}/tickets/${ticket.code}/sms`).set(bearer(w.owner.token)).send({})).status).toBe(404);
    expect((await api().post(`/events/${w.event._id}/tickets/ZZZZ0000/sms`).set(bearer(w.owner.token)).send({})).status).toBe(404);
  });

  it("does not send to a country with no SMS route, and says so", async () => {
    const w = await world();
    const ticket = await bought(w);
    Object.assign(process.env, { SMS_ROUTES: "257", SMS_257_PROVIDER: "log" });
    resetSmsRoutes();
    const res = await resend(w, ticket, w.owner.token, { phone: "14155550123" });
    process.env = { ...process.env, SMS_ROUTES: "" };
    delete process.env.SMS_ROUTES;
    resetSmsRoutes();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ sent: false, status: "unrouted" });
    expect(smsMock).not.toHaveBeenCalled();
  });

  it("lists the countries it can send to, so the form offers only those, and sends to a Rwandan number", async () => {
    const w = await world();
    const ticket = await bought(w);
    Object.assign(process.env, { SMS_ROUTES: "257,250", SMS_257_PROVIDER: "log", SMS_250_PROVIDER: "log" });
    resetSmsRoutes();
    try {
      const info = (await api().get(`/events/${w.event._id}/tickets/${ticket.code}/sms`).set(bearer(w.owner.token))).body;
      expect(info.countries).toEqual(["257", "250"]);
      const res = await resend(w, ticket, w.owner.token, { phone: "250788123456" });
      expect(res.body).toMatchObject({ to: "+250788123456", sent: true, language: "rw" });
      expect(smsMock.mock.calls[0][0]).toBe("+250788123456");
    } finally {
      delete process.env.SMS_ROUTES;
      resetSmsRoutes();
    }
  });
});
