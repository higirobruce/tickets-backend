import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId } from "./helpers";
import { ticketModel } from "../models/tickets";
import { issueTickets } from "../services/tickets";
import { eventModel } from "../models/events";
import { resetSmsRoutes } from "../services/sms/routes";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** An admin, an organiser with an event holding one bought ticket, and a rival organiser. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Buja Fest 2025", location: "Tanganyika Resort", packages: [{ title: "VIP", price: 5000, currency: "BIF" }] }));
  const doc: any = await eventModel.findById(dbId(event._id));
  const [ticket]: any = await issueTickets({ quantity: 1, event: doc._id, ticketPackage: doc.packages[0].toObject(), phone: "25779000111", payment: { provider: "mock", amount: 5000, currency: "BIF", phone: "25779000111" } });
  const preview = (token: string, key = ticket.code, on = event) => api().get(`/events/${on._id}/tickets/${key}/sms`).set(bearer(token));
  return { admin, owner, rival, event, doc, ticket, preview };
}

describe("previewing a ticket's SMS", () => {
  it("shows the message the buyer got, with their own link, and how big it is", async () => {
    const w = await world();
    const res = await w.preview(w.owner.token);
    expect(res.status).toBe(200);
    expect(res.body.text).toMatch(/^Billet confirmé: Buja Fest 2025\nBillet: [0-9A-Z]{4}-[0-9A-Z]{4}\nCatégorie: VIP\n.+, Tanganyika Resort\nQR: web\.test\/t\/[0-9A-Z]{8}\nMontrez ce QR\. Ne partagez pas\.$/);
    expect(res.body.text).toContain(`web.test/t/${w.ticket.code}`);
    expect(res.body).toMatchObject({ to: "+25779000111", language: "fr", messages: 1, unicode: false, perMessage: 160, ticket: `${w.ticket.code.slice(0, 4)}-${w.ticket.code.slice(4)}`, package: "VIP", link: `web.test/t/${w.ticket.code}` });
    expect(res.body.characters).toBeLessThanOrEqual(160);
    expect(res.body.qrCode).toMatch(/^data:image\/png;base64,/);
  });

  it("is the same text that goes out when the ticket is issued", async () => {
    const w = await world();
    const sms = (await import("../services/sms")).default as unknown as ReturnType<typeof vi.fn>;
    const sent = sms.mock.calls.find(([to]: any) => to === "+25779000111")![1];
    expect((await w.preview(w.owner.token)).body.text).toBe(sent);
  });

  it("each ticket has its own link", async () => {
    const w = await world();
    const [second]: any = await issueTickets({ quantity: 1, event: w.doc._id, ticketPackage: w.doc.packages[0].toObject(), phone: "25779000222" });
    const a = (await w.preview(w.owner.token)).body;
    const b = (await w.preview(w.owner.token, second.code)).body;
    expect(a.link).not.toBe(b.link);
    expect(b.link).toContain(second.code);
    expect(b.to).toBe("+25779000222");
  });

  it("follows the buyer's language, and says when there was no phone", async () => {
    const w = await world();
    const env = { ...process.env };
    Object.assign(process.env, { SMS_ROUTES: "257,1", SMS_257_PROVIDER: "log", SMS_1_PROVIDER: "log" });
    resetSmsRoutes();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const [english]: any = await issueTickets({ quantity: 1, event: w.doc._id, ticketPackage: w.doc.packages[0].toObject(), phone: "14155550123" });
    const en = (await w.preview(w.owner.token, english.code)).body;
    log.mockRestore();
    process.env = env;
    resetSmsRoutes();
    expect(en).toMatchObject({ language: "en", status: "sent", to: "+14155550123" });
    expect(en.text).toMatch(/^Buja Fest 2025 ticket confirmed\nTicket: /);
    const [free]: any = await issueTickets({ quantity: 1, event: w.doc._id, ticketPackage: w.doc.packages[0].toObject(), complimentary: true });
    const none = (await w.preview(w.owner.token, free.code)).body;
    expect(none).toMatchObject({ status: "none", language: "fr" });
    expect(none.to).toBeUndefined();
    expect(none.text).toContain(`web.test/t/${free.code}`);
  });

  it("works for a ticket sold before codes, by its number", async () => {
    const w = await world();
    await ticketModel.create({ number: 10000001, qrCode: "x", event: dbId(w.event._id), ticketPackage: { title: "VIP", price: 5000 }, payment: { phone: "25779000333" } });
    const res = await w.preview(w.owner.token, "10000001");
    expect(res.status).toBe(200);
    expect(res.body.text).toContain("Billet: 10000001");
    expect(res.body.text).toContain("web.test/t/10000001");
  });

  it("is for the event's organiser and admins only, and only for this event's tickets", async () => {
    const w = await world();
    expect((await api().get(`/events/${w.event._id}/tickets/${w.ticket.code}/sms`)).status).toBe(401);
    expect((await w.preview(w.rival.token)).status).toBe(403);
    expect((await w.preview(w.admin.token)).status).toBe(200);
    // A ticket of another event is not found through this one
    const { body: other } = await api().post("/events").set(bearer(w.rival.token)).send(eventBody({ title: "Other" }));
    expect((await w.preview(w.rival.token, w.ticket.code, other)).status).toBe(404);
    expect((await w.preview(w.owner.token, "ZZZZ0000")).status).toBe(404);
    expect((await w.preview(w.owner.token, "not-a-ticket")).status).toBe(404);
  });
});
