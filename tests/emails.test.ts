import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import sendMessage from "../services/sms";
import { api, registerAndLogin, registerOrganiser, eventBody, seedDesk } from "./helpers";
import { mailbox } from "./mailbox";
import { emailModel } from "../models/emails";
import { ticketModel } from "../models/tickets";
import { userModel } from "../models/users";
import { resetProviders } from "../services/providers/registry";
import { emailLanguage, emailTickets, maskedEmail, validEmail } from "../services/email";
import { MAX_ATTEMPTS, RETRY_MINUTES, drainOutbox, queueEmail } from "../services/outbox";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const env = { ...process.env };
const mail = mailbox();

beforeAll(() => {
  process.env.PAYMENTS_MODE = "mock";
  process.env.PAYMENT_PROVIDERS = "mock,merchant";
  resetProviders();
  mail.on();
});
afterAll(() => { mail.off(); process.env = { ...env }; resetProviders(); });
beforeEach(() => { smsMock.mockReset(); mail.reset(); });

async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Buja Fest", packages: [{ title: "VIP", price: 5000, currency: "BIF" }] }));
  const buy = (body: any = {}) => api().post("/payments/start").send({ provider: "mock", eventId: event._id, packageId: event.packages[0]._id, quantity: 1, phone: "79123456", ...body });
  /** Buys, collects the tickets and sends what the outbox holds. */
  const bought = async (body: any = {}) => {
    const start = await buy(body);
    const done = await api().get(`/payments/${start.body.refId}`);
    await mail.flush();
    return { start, done, tickets: done.body.tickets as any[] };
  };
  // Signing up the organisers sent their own emails; the tests look at what follows.
  await mail.flush();
  mail.reset();
  return { admin, owner, rival, event, buy, bought };
}

describe("checking an email address", () => {
  it("accepts ordinary addresses, trimmed and lowercased", () => {
    expect(validEmail("  Jean.Claude@Gmail.COM ")).toBe("jean.claude@gmail.com");
    expect(validEmail("a+tag@sub.example.co.bi")).toBe("a+tag@sub.example.co.bi");
  });

  it("refuses what cannot be an address", () => {
    for (const bad of ["", "   ", "abc", "a@b", "a@b.c", "a b@c.com", "a@@c.com", "a@c..com", "@c.com", "a@.com", "a@c.com.", undefined, null, 5, "a".repeat(250) + "@x.com"]) {
      expect(validEmail(bad), String(bad)).toBeNull();
    }
  });

  it("hides most of the name when it tells a buyer where the copy went", () => {
    expect(maskedEmail("jean@gmail.com")).toBe("j•••@gmail.com");
    expect(maskedEmail("Jeanclaude@Gmail.com")).toBe("j••••@gmail.com");
    expect(maskedEmail("a@bc.com")).toBe("a•@bc.com");
    expect(maskedEmail("nope")).toBeUndefined();
    expect(maskedEmail(undefined)).toBeUndefined();
  });
});

describe("the ticket email after a purchase", () => {
  it("is one email for each ticket, each with only its own QR code and link", async () => {
    const w = await world();
    const { tickets } = await w.bought({ quantity: 3, buyer: { name: "Jean Claude", email: "  Jean@Example.com " } });
    expect(tickets).toHaveLength(3);
    expect(mail.sent).toHaveLength(3);
    const codes = tickets.map((t) => String(t.code ?? t.number));
    for (const [i, m] of mail.sent.entries()) {
      expect(m.to).toBe("jean@example.com");
      expect(m.from).toBe("TikEventz <tickets@tikeventz.test>");
      expect(m.subject).toMatch(/Buja Fest/);
      expect(m.attachments).toHaveLength(1);
      expect(m.attachments[0].contentType).toBe("image/png");
      expect(Buffer.isBuffer(m.attachments[0].content) && m.attachments[0].content.length > 100).toBe(true);
      expect(m.html).toContain(`cid:${m.attachments[0].cid}`);
      expect(codes.filter((code) => m.html.includes(code))).toEqual([codes[i]]);
      expect(m.text).toContain("/tickets/");
      expect(m.html).toContain("Jean Claude");
    }
  });

  it("is in French for a Burundi number", async () => {
    const w = await world();
    await w.bought({ buyer: { email: "jean@example.com" } });
    expect(mail.sent[0].subject).toMatch(/^Votre billet/);
  });

  it("is in English for a number outside Burundi, and records which tickets it covers", async () => {
    const w = await world();
    await w.bought({ buyer: { email: "jean@example.com" } });
    const ticket = await ticketModel.findOne();
    const email = await emailModel.findOne({ kind: "tickets" });
    expect(email!.tickets.map(String)).toContain(String(ticket!._id));
    mail.reset();
    for (const phone of ["250788123456", "+14155550123"]) {
      await emailTickets("kim@example.com", [ticket], null, { phone });
      await mail.flush();
    }
    expect(mail.sent.map((m) => m.subject.split(" ")[0] + " " + m.subject.split(" ")[1])).toEqual(["Your ticket", "Your ticket"]);
    expect(emailLanguage("25779123456")).toBe("fr");
    expect(emailLanguage(undefined)).toBe("fr");
  });

  it("is not sent when the buyer gave no address, and the purchase still works", async () => {
    const w = await world();
    const { tickets } = await w.bought();
    expect(tickets).toHaveLength(1);
    expect(mail.sent).toHaveLength(0);
    expect(await emailModel.countDocuments({ kind: "tickets" })).toBe(0);
  });

  it("is polled again without a second email going out", async () => {
    const w = await world();
    const start = await w.buy({ buyer: { email: "jean@example.com" } });
    await api().get(`/payments/${start.body.refId}`);
    await api().get(`/payments/${start.body.refId}`);
    await mail.flush();
    expect(mail.sent).toHaveLength(1);
  });

  it("is refused up front for an address that cannot be one, before any payment starts", async () => {
    const w = await world();
    for (const bad of ["jean", "jean@", "jean@x", "a b@c.com"]) {
      const res = await w.buy({ buyer: { email: bad } });
      expect(res.status, bad).toBe(400);
      expect(res.body.errorMessage).toMatch(/email address does not look right/);
    }
    for (const empty of ["", "  ", null, undefined]) expect((await w.buy({ buyer: { email: empty } })).status).toBe(200);
  });

  it("tells the buyer where the copy went, only when email is set up", async () => {
    const w = await world();
    const start = await w.buy({ buyer: { email: "jeanclaude@example.com" } });
    const done = await api().get(`/payments/${start.body.refId}`);
    expect(done.body.emailedTo).toBe("j••••@example.com");
    mail.off();
    try {
      const again = await w.buy({ buyer: { email: "jeanclaude@example.com" } });
      const plain = await api().get(`/payments/${again.body.refId}`);
      expect(plain.body.emailedTo).toBeUndefined();
    } finally {
      mail.on();
    }
  });

  it("does nothing, and nothing breaks, when email is not set up", async () => {
    const w = await world();
    mail.off();
    try {
      const { tickets } = await w.bought({ buyer: { email: "jean@example.com" } });
      expect(tickets).toHaveLength(1);
      expect(await emailModel.countDocuments({ kind: "tickets" })).toBe(0);
    } finally {
      mail.on();
    }
  });
});

describe("the outbox", () => {
  const first = async () => (await emailModel.findOne().sort({ createdAt: -1 }))!;
  const queued = (to = "jean@example.com") => queueEmail({ kind: "test", to, subject: "Hello", text: "Hi", html: "<p>Hi</p>" });
  /** One put straight in the outbox: queueing starts a run of its own, which could take it first. */
  const stored = () => emailModel.create({ kind: "test", to: "jean@example.com", subject: "Hello", text: "Hi", html: "<p>Hi</p>" });

  it("returns at once, and sends in the background", async () => {
    mail.failWith(() => { throw new Error("should not run before the outbox does"); });
    const doc = await queued();
    expect(doc.status).toBe("queued");
    mail.failWith(null);
    await mail.flush();
    expect((await first()).status).toBe("sent");
    expect(mail.sent).toHaveLength(1);
  });

  it("keeps an email whose first try failed, and tries again after the wait", async () => {
    mail.failWith(() => new Error("connect ETIMEDOUT"));
    await queued();
    await mail.flush();
    let doc = await first();
    expect(doc).toMatchObject({ status: "queued", attempts: 1, permanent: false });
    expect(doc.lastError).toMatch(/ETIMEDOUT/);
    expect(doc.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + (RETRY_MINUTES[0] - 0.5) * 60_000);
    await mail.flush();
    expect((await first()).attempts).toBe(1); // not due yet, so not tried again
    mail.failWith(null);
    await emailModel.updateOne({ _id: doc._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await mail.flush();
    doc = await first();
    expect(doc).toMatchObject({ status: "sent", attempts: 2 });
    expect(doc.lastError).toBeFalsy();
    expect(mail.sent).toHaveLength(1);
  });

  it("waits longer after each failure, then gives up", async () => {
    mail.failWith(() => new Error("connect ETIMEDOUT"));
    await queued();
    const waits: number[] = [];
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await emailModel.updateMany({ status: "queued" }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
      const before = Date.now();
      await mail.flush();
      const doc = await first();
      waits.push(Math.round((doc.nextAttemptAt.getTime() - before) / 60_000));
    }
    const doc = await first();
    expect(doc).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, permanent: false });
    expect(waits.slice(0, RETRY_MINUTES.length)).toEqual(RETRY_MINUTES);
    await mail.flush();
    expect((await first()).attempts).toBe(MAX_ATTEMPTS); // a failed one is left alone
  });

  it("gives up at once on an address the mail server says does not exist", async () => {
    mail.failWith(() => Object.assign(new Error("Recipient address rejected: User unknown"), { responseCode: 550, command: "RCPT TO", response: "550 5.1.1 User unknown" }));
    await queued("nobody@example.com");
    await mail.flush();
    expect(await first()).toMatchObject({ status: "failed", attempts: 1, permanent: true });
  });

  it("does not give up on a busy mail server (4xx)", async () => {
    mail.failWith(() => Object.assign(new Error("Try again later"), { responseCode: 451, command: "RCPT TO" }));
    await queued();
    await mail.flush();
    expect(await first()).toMatchObject({ status: "queued", permanent: false });
  });

  it("picks up an email a crashed run left half-sent", async () => {
    const doc = await stored();
    await emailModel.updateOne({ _id: doc._id }, { $set: { status: "sending", lockedAt: new Date(Date.now() - 10 * 60_000), attempts: 1 } });
    await drainOutbox();
    expect(await first()).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("leaves one that another run is sending", async () => {
    const doc = await stored();
    await emailModel.updateOne({ _id: doc._id }, { $set: { status: "sending", lockedAt: new Date() } });
    await mail.flush();
    expect(mail.sent).toHaveLength(0);
  });

  it("sends each email once, even when runs overlap", async () => {
    await Promise.all([queued("a@example.com"), queued("b@example.com"), queued("c@example.com")]);
    await Promise.all([mail.flush(), mail.flush(), mail.flush()]);
    expect(mail.sent.map((m) => m.to).sort()).toEqual(["a@example.com", "b@example.com", "c@example.com"]);
  });

  it("sends the reply-to address when one is set", async () => {
    process.env.EMAIL_REPLY_TO = "help@tikeventz.example";
    try {
      await queued();
      await mail.flush();
      expect(mail.sent[0].replyTo).toBe("help@tikeventz.example");
    } finally {
      delete process.env.EMAIL_REPLY_TO;
    }
  });
});

describe("a ticket's email, for the organiser", () => {
  const info = (w: any, ticket: any, token = w.owner.token) => api().get(`/events/${w.event._id}/tickets/${ticket.code}/sms`).set(bearer(token));
  const resend = (w: any, ticket: any, token: string, body: any = {}) => api().post(`/events/${w.event._id}/tickets/${ticket.code}/email`).set(bearer(token)).send(body);

  it("shows that it was sent, to whom, and when", async () => {
    const w = await world();
    const { tickets } = await w.bought({ buyer: { email: "jean@example.com" } });
    const res = await info(w, tickets[0]);
    expect(res.body.email).toMatchObject({ configured: true, to: "jean@example.com", status: "sent", resends: 0, maxResends: 5 });
    expect(res.body.email.sentAt).toBeTruthy();
  });

  it("shows why it failed, in the mail server's words", async () => {
    const w = await world();
    mail.failWith(() => Object.assign(new Error("nope"), { responseCode: 550, command: "RCPT TO", response: "550 mailbox unavailable" }));
    const { tickets } = await w.bought({ buyer: { email: "jean@example.com" } });
    const res = await info(w, tickets[0]);
    expect(res.body.email).toMatchObject({ status: "failed", permanent: true });
    expect(res.body.email.error).toMatch(/mailbox unavailable/);
  });

  it("says when there is no address, and when email is not set up", async () => {
    const w = await world();
    const { tickets } = await w.bought();
    expect((await info(w, tickets[0])).body.email).toMatchObject({ configured: true, status: "none", resends: 0 });
    mail.off();
    try {
      expect((await info(w, tickets[0])).body.email).toMatchObject({ configured: false, status: "off" });
    } finally {
      mail.on();
    }
  });

  it("goes again to the address the ticket has", async () => {
    const w = await world();
    const { tickets } = await w.bought({ quantity: 2, buyer: { name: "Jean", email: "jean@example.com" } });
    mail.reset();
    const res = await resend(w, tickets[0], w.owner.token);
    expect(res.status).toBe(200);
    await mail.flush();
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe("jean@example.com");
    expect(mail.sent[0].attachments).toHaveLength(1); // this ticket only
    expect(res.body).toMatchObject({ resends: 1, to: "jean@example.com" });
    expect((await info(w, tickets[0])).body.email).toMatchObject({ status: "sent", resends: 1 });
  });

  it("goes to a corrected address, which then becomes the ticket's", async () => {
    const w = await world();
    const { tickets } = await w.bought({ buyer: { name: "Jean", email: "jena@example.com" } });
    mail.reset();
    const res = await resend(w, tickets[0], w.owner.token, { email: "  Jean@Example.com " });
    expect(res.status).toBe(200);
    await mail.flush();
    expect(mail.sent[0].to).toBe("jean@example.com");
    const stored = await ticketModel.findOne({ "buyer.email": "jean@example.com" });
    expect(stored!.buyer).toMatchObject({ name: "Jean", email: "jean@example.com" });
    expect((await info(w, tickets[0])).body.email.to).toBe("jean@example.com");
  });

  it("can give a ticket with no address one", async () => {
    const w = await world();
    const { tickets } = await w.bought();
    const none = await resend(w, tickets[0], w.owner.token);
    expect(none.status).toBe(400);
    expect(none.body.errorMessage).toMatch(/no email address/);
    expect((await resend(w, tickets[0], w.owner.token, { email: "late@example.com" })).status).toBe(200);
    await mail.flush();
    expect(mail.sent[0].to).toBe("late@example.com");
  });

  it("refuses an address that cannot be one", async () => {
    const w = await world();
    const { tickets } = await w.bought({ buyer: { email: "jean@example.com" } });
    mail.reset();
    for (const bad of ["jean", "a@b", "a b@c.com", 42]) expect((await resend(w, tickets[0], w.owner.token, { email: bad })).status, String(bad)).toBe(400);
    await mail.flush();
    expect(mail.sent).toHaveLength(0);
  });

  it("is limited to five sends for a ticket", async () => {
    const w = await world();
    const { tickets } = await w.bought({ buyer: { email: "jean@example.com" } });
    for (let i = 0; i < 5; i++) expect((await resend(w, tickets[0], w.owner.token)).status).toBe(200);
    const sixth = await resend(w, tickets[0], w.owner.token);
    expect(sixth.status).toBe(409);
    expect(sixth.body.errorMessage).toMatch(/5 times/);
  });

  it("is for the event's organiser and admins, for this event's tickets only", async () => {
    const w = await world();
    const { tickets } = await w.bought({ buyer: { email: "jean@example.com" } });
    expect((await api().post(`/events/${w.event._id}/tickets/${tickets[0].code}/email`).send({})).status).toBe(401);
    expect((await resend(w, tickets[0], w.rival.token)).status).toBe(403);
    expect((await resend(w, tickets[0], w.admin.token)).status).toBe(200);
    const { body: other } = await api().post("/events").set(bearer(w.owner.token)).send(eventBody({ title: "Elsewhere" }));
    expect((await api().post(`/events/${other._id}/tickets/${tickets[0].code}/email`).set(bearer(w.owner.token)).send({})).status).toBe(404);
  });

  it("says so when email is not set up, and sends nothing", async () => {
    const w = await world();
    const { tickets } = await w.bought({ buyer: { email: "jean@example.com" } });
    mail.off();
    try {
      const res = await resend(w, tickets[0], w.owner.token);
      expect(res.status).toBe(409);
      expect(res.body.errorMessage).toMatch(/not set up/);
    } finally {
      mail.on();
    }
  });
});

describe("the other emails", () => {
  it("tells an organiser their sign up was received, and every admin that one is waiting", async () => {
    await registerAndLogin("admin@example.com");
    await userModel.updateOne({ email: "admin@example.com" }, { $set: { role: "admin", status: "active" } });
    mail.reset();
    const signup = await registerOrganiser("newco@example.com", "New Co");
    expect(signup.status).toBe(201);
    await mail.flush();
    const toOrganiser = mail.sent.find((m) => m.to === "newco@example.com");
    const toAdmin = mail.sent.find((m) => m.to === "admin@example.com");
    expect(toOrganiser.subject).toBeTruthy();
    expect(toOrganiser.text).toContain("New Co");
    expect(toAdmin.subject).toMatch(/New organiser waiting: New Co/);
    expect(toAdmin.text).toContain("newco@example.com");
    expect(toAdmin.text).toContain("/admin/platform");
    expect(mail.sent.filter((m) => m.to === "newco@example.com")).toHaveLength(1);
  });

  it("never emails a deactivated admin", async () => {
    await registerAndLogin("gone@example.com");
    await userModel.updateOne({ email: "gone@example.com" }, { $set: { role: "admin", status: "deactivated" } });
    mail.reset();
    await registerOrganiser("newco@example.com", "New Co");
    await mail.flush();
    expect(mail.sent.some((m) => m.to === "gone@example.com")).toBe(false);
  });

  it("refuses an account with an address that cannot be one", async () => {
    const res = await api().post("/users/register").send({ firstName: "A", lastName: "B", email: "not-an-email", password: "pw-123456", organisation: "X", phoneNumber: { countryCode: "257", phone: "79123456" } });
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toMatch(/valid email/);
  });

  it("sends the reset link once, and erases it from the outbox after it went", async () => {
    await registerAndLogin("gate@example.com");
    await mail.flush();
    mail.reset();
    expect((await api().post("/users/forgot").send({ email: "gate@example.com" })).status).toBeLessThan(300);
    await mail.flush();
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].text).toMatch(/https?:\/\/\S+/);
    const stored: any = await emailModel.findOne({ kind: "reset" }).lean();
    expect(stored.status).toBe("sent");
    expect(stored.text).toBeUndefined();
    expect(stored.html).toBeUndefined();
  });

  it("erases a reset link even when it could not be sent", async () => {
    await registerAndLogin("gate@example.com");
    await mail.flush();
    mail.reset();
    mail.failWith(() => Object.assign(new Error("no such user"), { responseCode: 550, command: "RCPT TO" }));
    await api().post("/users/forgot").send({ email: "gate@example.com" });
    await mail.flush();
    const stored: any = await emailModel.findOne({ kind: "reset" }).lean();
    expect(stored.status).toBe("failed");
    expect(stored.text).toBeUndefined();
  });

  it("tells a buyer whose merchant payment was refused", async () => {
    await seedDesk();
    const admin = await registerAndLogin("admin@example.com");
    const owner = await registerOrganiser("owner@example.com");
    const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Buja Fest", packages: [{ title: "VIP", price: 5000, currency: "BIF" }] }));
    const start = await api().post("/payments/start").send({ provider: "merchant", eventId: event._id, packageId: event.packages[0]._id, quantity: 1, phone: "79123456", transactionId: "MP100ABC", buyer: { email: "jean@example.com" } });
    expect(start.status).toBe(202);
    await mail.flush();
    mail.reset();
    const res = await api().post(`/agent/payments/${start.body.refId}/reject`).set(bearer(admin.token)).send({ reason: "No such payment" });
    expect(res.status).toBe(200);
    await mail.flush();
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0].to).toBe("jean@example.com");
    expect(mail.sent[0].text).toContain("MP100ABC");
  });
});
