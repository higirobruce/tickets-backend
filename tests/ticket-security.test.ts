import { describe, expect, it, vi, beforeEach } from "vitest";
import mongoose from "mongoose";
import sendMessage from "../services/sms";
import { ticketModel } from "../models/tickets";
import { issueTickets } from "../services/tickets";
import { newTicketCode, ticketQuery, ticketRef } from "../services/ticketCodes";
import { publicId } from "../services/publicIds";
import { api, eventBody, registerOrganiser, dbId, fromApi, openGates } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;
beforeEach(() => smsMock.mockReset());

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** An organiser, their event and one sold ticket with everything private filled in. */
async function sold() {
  const owner = await registerOrganiser();
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody());
  await openGates();
  const [ticket]: any[] = await issueTickets({
    quantity: 1,
    event: dbId(event._id),
    ticketPackage: fromApi(event.packages[0]),
    phone: "25779000111",
    buyer: { name: "Aline", email: "aline@example.com" },
    payment: { provider: "lumicash", ref: "LC1", amount: 5000, currency: "BIF", phone: "25779000111" },
  });
  return { owner, event, ticket };
}

describe("ticket codes", () => {
  it("are eight random characters without look-alikes, never only digits", () => {
    const codes = Array.from({ length: 2000 }, newTicketCode);
    for (const code of codes) {
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
      expect(code).toMatch(/[A-Z]/);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("read the way people type them", () => {
    for (const typed of ["K70M-1F1D", "k70m1f1d", " k70m 1f1d ", "K7OM-IFLD"]) expect(ticketQuery(typed)).toEqual({ code: "K70M1F1D" });
    for (const junk of ["", "hello", "K70M-1F1", "K70M-1F1DX", "U70M1F1D", "5f0000000000000000000001", "{$ne:1}"]) expect(ticketQuery(junk)).toBeNull();
    expect(ticketRef({ code: "K70M1F1D", number: 10000001 })).toBe("K70M-1F1D");
    expect(ticketRef({ number: 10000001 })).toBe("10000001");
  });

  it("go into the QR link and the SMS", async () => {
    const { ticket } = await sold();
    expect(ticket.code).toHaveLength(8);
    const [, message] = smsMock.mock.calls[0];
    expect(message).toContain(ticketRef(ticket));
    expect(message).toContain(`\nweb.test/t/${ticket.code}`);
    expect(message).not.toContain(String(ticket.number));
    // Messages sent before the short link carry the old one, which keeps working
    const link = await api().get(`/tickets/validate/${ticket.code}?showOnly=1`);
    expect(link.headers.location).toBe(`http://web.test/tickets/${ticket.code}?showOnly=1`);
  });
});

describe("many buyers at once", () => {
  it("all get their tickets, none sharing a code or number", async () => {
    const owner = await registerOrganiser();
    const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody());
    const batches = await Promise.all(
      Array.from({ length: 40 }, () => issueTickets({ quantity: 3, event: dbId(event._id), ticketPackage: fromApi(event.packages[0]) }))
    );
    const tickets: any[] = batches.flat();
    expect(tickets).toHaveLength(120);
    expect(new Set(tickets.map((t) => t.code)).size).toBe(120);
    expect(new Set(tickets.map((t) => t.number)).size).toBe(120);
  });

  it("the database itself refuses a repeated code or number", async () => {
    const { ticket } = await sold();
    for (const copy of [{ code: ticket.code, number: 1 }, { code: "ZZZZZZZZ", number: ticket.number }]) {
      await expect(ticketModel.create({ ...copy, qrCode: "x" })).rejects.toMatchObject({ code: 11000 });
    }
  });
});

describe("someone who does not hold a ticket", () => {
  it("cannot reach it by its number, signed in or not", async () => {
    const { owner, ticket } = await sold();
    const n = ticket.number;
    for (const path of [`/tickets/${n}`, `/tickets/validate/${n}`, `/tickets/show/${n}`]) expect((await api().get(path)).status).toBe(404);
    for (const path of [`/tickets/scan/${n}`, `/tickets/consume/${n}`]) expect((await api().post(path).set(bearer(owner.token))).status).toBe(404);
    expect((await ticketModel.findById(ticket._id))!.status).toBe("pending");
  });

  it("sees nothing about the buyer or the payment, even with the code", async () => {
    const { ticket } = await sold();
    const res = await api().get(`/tickets/${ticket.code}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["about", "code", "event", "qrCode", "status", "ticketPackage", "updatedAt"]);
    expect(Object.keys(res.body.ticketPackage).sort()).toEqual(["currency", "price", "title"]);
    expect(JSON.stringify(res.body)).not.toMatch(/Aline|aline@|79000111|LC1/);
  });

  it("cannot open it by database id, signed in or not", async () => {
    const { owner, ticket } = await sold();
    for (const id of [String(ticket._id), publicId(ticket._id)]) {
      expect((await api().get(`/tickets/${id}`)).status).toBe(404);
      expect((await api().get(`/tickets/${id}`).set(bearer(owner.token))).status).toBe(404);
    }
  });

  it("never receives a database id", async () => {
    const { owner, event, ticket } = await sold();
    const admin = await api().post("/users").send({ firstName: "Admin", email: "admin@example.com", password: "pw-123456" });
    expect(admin.status).toBeLessThan(500);
    const db = mongoose.connection.db!;
    const ids: string[] = [];
    for (const collection of await db.collections()) {
      for (const doc of await collection.find().toArray()) {
        JSON.stringify(doc, (_field, value) => (typeof value === "string" && /^[0-9a-f]{24}$/.test(value) ? (ids.push(value), value) : value));
      }
    }
    expect(ids.length).toBeGreaterThan(4);
    const asOwner = bearer(owner.token);
    const key = publicId(ticket.event);
    const responses = await Promise.all([
      api().get("/events"),
      api().get(`/events/${event.slug}`),
      api().get("/events/mine").set(asOwner),
      api().get(`/events/${key}/dashboard`).set(asOwner),
      api().get(`/events/${key}/attendees.csv`).set(asOwner),
      api().get("/tickets").set(asOwner),
      api().get(`/tickets/${ticket.code}`),
      api().get(`/tickets/scan/${ticket.code}`).set(asOwner),
      api().get("/users/me").set(asOwner),
      api().post("/users/login").send({ username: "owner@example.com", password: "pw-123456" }),
      api().post(`/events/${key}/complimentary`).set(asOwner).send({ email: "guest@example.com", packageId: event.packages[0]._id, quantity: 1 }),
      api().post(`/tickets/scan/${ticket.code}`).set(asOwner),
    ]);
    for (const res of responses) {
      expect(res.status).toBeLessThan(300);
      // A login token is readable by whoever holds it, so look inside it too.
      const token = res.body?.token ? Buffer.from(res.body.token.split(".")[1], "base64url").toString() : "";
      const text = `${res.text}${token}`;
      expect(ids.filter((id) => text.includes(id))).toEqual([]);
    }
  });

  it("cannot make a ticket for someone else's event, or use the removed routes", async () => {
    const { event, ticket } = await sold();
    const attacker = await registerOrganiser("other@example.com", "Other");
    await api().post("/users/staff").set(bearer(attacker.token)).send({ firstName: "Fake", email: "fake@example.com", password: "pw-123456" });
    const { body: staff } = await api().post("/users/login").send({ username: "fake@example.com", password: "pw-123456" });
    for (const token of [staff.token, attacker.token]) {
      for (const path of ["/tickets", "/tickets/batch/2", "/tickets/fromPayload", `/tickets/sell/${ticket.number}`, "/momo/requestToPay", "/momo/sendSMS", "/momo/getToken"]) {
        const res = await api().post(path).set(bearer(token)).send({ event: dbId(event._id), ticketPackage: fromApi(event.packages[0]), partyId: "25779000333", ticketNumber: 1, eventTitle: "words" });
        expect([path, res.status]).toEqual([path, 404]);
      }
    }
    expect((await api().post(`/tickets/scan/${ticket.code}`).set(bearer(staff.token))).status).toBe(403);
    expect(await ticketModel.countDocuments()).toBe(1);
    expect(smsMock).toHaveBeenCalledTimes(1); // only the buyer's own
  });
});

describe("the gate", () => {
  it("admits a typed code or a scanned link once", async () => {
    const { owner, ticket } = await sold();
    const typed = ticketRef(ticket).toLowerCase();
    const look = await api().get(`/tickets/scan/${typed}`).set(bearer(owner.token));
    expect(look.body.ticket.code).toBe(ticket.code);
    const link = encodeURIComponent(`http://api.test/tickets/validate/${ticket.code}`);
    expect((await api().post(`/tickets/scan/${link}`).set(bearer(owner.token))).body.admitted).toBe(true);
    expect((await api().post(`/tickets/scan/${typed}`).set(bearer(owner.token))).status).toBe(409);
    expect((await api().post("/tickets/scan/not-a-ticket").set(bearer(owner.token))).status).toBe(400);
  });
});
