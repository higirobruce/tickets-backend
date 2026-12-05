import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import sendMessage from "../services/sms";
import { mailbox } from "./mailbox";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, openGates } from "./helpers";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { ticketModel } from "../models/tickets";
import { paymentModel } from "../models/payments";
import { settlePayment } from "../services/payments";
import { resetProviders } from "../services/providers/registry";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const mail = mailbox();
beforeAll(() => mail.on());
afterAll(() => mail.off());

const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;
/** The first link in the text of the email sent to this address. */
const linkIn = (to: string, subject: RegExp) => mail.sent.find((m) => m.to === to && subject.test(m.subject))?.text.match(/https?:\/\/\S+/)?.[0] as string;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
beforeEach(() => { smsMock.mockReset(); mail.reset(); process.env.PAYMENTS_MODE = "mock"; resetProviders(); });

const PASSWORD = "pw-123456";
const login = (username: string, password = PASSWORD) => api().post("/users/login").send({ username, password });
const signUp = (email: string) => api().post("/users/register").send({ firstName: "New", lastName: "Person", email, password: PASSWORD, organisation: "New Org", phoneNumber: { countryCode: "257", phone: "79000555" } });

async function platform() {
  const admin = await registerAndLogin("admin@example.com");
  const setStatus = (id: string, status: string) => api().put(`/admin/users/${id}/status`).set(bearer(admin.token)).send({ status });
  const row = async (email: string) => (await api().get("/admin/overview").set(bearer(admin.token))).body.organisers.find((o: any) => o.email === email);
  return { admin, setStatus, row };
}

/** An active organiser with a gate account, an event and one sold ticket. */
async function running() {
  const base = await platform();
  const owner = await registerOrganiser();
  await api().post("/users/staff").set(bearer(owner.token)).send({ firstName: "Gate", email: "gate1@example.com", password: PASSWORD });
  const staff = (await login("gate1@example.com")).body;
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: [{ title: "Regular", price: 5000, currency: "BIF", capacity: 10 }] }));
  const buy = () => api().post("/payments/start").send({ provider: "mock", eventId: event._id, packageId: event.packages[0]._id, quantity: 1, phone: "79000111" });
  const { body: sale } = await buy();
  return { ...base, owner, staff, event, buy, ticket: sale.tickets[0] };
}

describe("a new account", () => {
  it("is pending: signing up gives no login", async () => {
    const res = await signUp("new@example.com");
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ loggedIn: false, message: expect.stringMatching(/awaiting approval/) });
    expect((await userModel.findOne({ email: "new@example.com" }))!.status).toBe("pending");
  });

  it("cannot log in, and says why only to someone who knows the password", async () => {
    await signUp("new@example.com");
    const right = await login("new@example.com");
    expect(right.status).toBe(403);
    expect(right.body.errorMessage).toMatch(/awaiting approval/);
    expect(right.body.token).toBeUndefined();
    const wrong = await login("new@example.com", "not-the-password");
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual({ errorMessage: "Invalid username or password" });
  });

  it("gets no login from a password reset either", async () => {
    await signUp("new@example.com");
    await api().post("/users/forgot").send({ email: "new@example.com" });
    await mail.flush();
    const token = new URL(linkIn("new@example.com", /password|mot de passe/i)).searchParams.get("token");
    const res = await api().post("/users/reset").send({ token, password: "new-pass-123" });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeUndefined();
    expect(res.body.message).toMatch(/password has been changed.*awaiting approval/);
    expect((await login("new@example.com", "new-pass-123")).status).toBe(403);
  });

  it("is listed first for the admin, and can log in once activated, with a notice", async () => {
    const { setStatus, row, admin } = await platform();
    await registerOrganiser("old@example.com");
    await signUp("new@example.com");
    await registerOrganiser("newer@example.com");
    const overview = (await api().get("/admin/overview").set(bearer(admin.token))).body;
    expect(overview.totals.pending).toBe(1);
    expect(overview.organisers[0]).toMatchObject({ email: "new@example.com", status: "pending" });
    expect(JSON.stringify(overview)).not.toMatch(/password|salt|statusHistory/);

    const res = await setStatus((await row("new@example.com"))._id, "active");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("active");
    expect((await login("new@example.com")).status).toBe(200);
    expect(smsMock).toHaveBeenCalledWith("+25779000555", expect.stringContaining("http://web.test/admin"), "TIKEVENTZ");
    await mail.flush();
    const active = mail.sent.find((m) => m.to === "new@example.com" && /activ/i.test(m.subject));
    expect(active.text).toContain("http://web.test/admin");
    expect(active.subject).toBe("Votre compte TikEventz est activé"); // the account's phone is Burundian, so French
  });
});

describe("deactivating an organiser", () => {
  it("signs them and their gate staff out on their next action, and blocks login", async () => {
    const { owner, staff, setStatus, ticket } = await running();
    expect((await setStatus(owner.user._id, "deactivated")).status).toBe(200);
    for (const token of [owner.token, staff.token]) {
      const res = await api().get("/events/mine").set(bearer(token));
      expect(res.status).toBe(401);
      expect(res.body.accountBlocked).toBe(true);
    }
    expect((await api().post(`/tickets/scan/${ticket.code}`).set(bearer(staff.token))).status).toBe(401);
    expect((await login("owner@example.com")).body.errorMessage).toMatch(/deactivated/);
    expect((await login("gate1@example.com")).body.errorMessage).toMatch(/organiser you scan for is not active/);
  });

  it("takes their events off sale and off the public site", async () => {
    const { owner, event, buy, setStatus, admin } = await running();
    await setStatus(owner.user._id, "deactivated");
    expect((await api().get("/events")).body).toEqual([]);
    expect((await api().get(`/events/${event.slug}`)).status).toBe(404);
    const sale = await buy();
    expect(sale.status).toBe(400);
    expect(sale.body.errorMessage).toMatch(/not on sale/);
    const [mine] = (await api().get("/events/mine").set(bearer(admin.token))).body;
    expect(mine.offSale).toBe(true);
    expect((await api().get(`/events/${event.slug}/dashboard`).set(bearer(admin.token))).body.event.offSale).toBe(true);
  });

  it("leaves sold tickets valid: they open, and the platform admin can admit them", async () => {
    const { owner, ticket, setStatus, admin, event } = await running();
    await openGates();
    await setStatus(owner.user._id, "deactivated");
    const view = await api().get(`/tickets/${ticket.code}`);
    expect(view.body).toMatchObject({ status: "pending", about: { title: event.title, location: event.location } });
    expect(view.body.about.slug).toBeUndefined(); // no link to a page the public cannot open
    expect((await api().post(`/tickets/scan/${ticket.code}`).set(bearer(admin.token))).body.admitted).toBe(true);
  });

  it("still issues the tickets of a payment already in progress", async () => {
    const { owner, event, setStatus } = await running();
    const stored = await eventModel.findById(dbId(event._id));
    const payment = await paymentModel.create({ refId: "in-progress", provider: "mock", amount: 5000, currency: "BIF", event: stored!._id, ticketPackage: stored!.packages[0], quantity: 1 });
    await setStatus(owner.user._id, "deactivated");
    const result = await settlePayment(payment, { outcome: "successful", providerRef: "R", raw: {} });
    expect(result.body.tickets).toHaveLength(1);
  });

  it("is undone by reactivating, and every change is recorded", async () => {
    const { owner, staff, event, buy, setStatus, admin } = await running();
    await setStatus(owner.user._id, "deactivated");
    await setStatus(owner.user._id, "deactivated"); // nothing changes, nothing recorded
    expect((await setStatus(owner.user._id, "active")).status).toBe(200);
    for (const token of [owner.token, staff.token]) expect((await api().get("/events/mine").set(bearer(token))).status).not.toBe(401);
    expect((await api().get(`/events/${event.slug}`)).status).toBe(200);
    expect((await buy()).status).toBe(200);
    const saved: any = await userModel.findById(dbId(owner.user._id));
    expect(saved.statusHistory.map((h: any) => h.status)).toEqual(["deactivated", "active"]);
    expect(String(saved.statusHistory[0].by)).toBe(dbId(admin.user._id));
    expect(saved.statusHistory[0].at).toBeInstanceOf(Date);
  });

  it("does not touch other organisers", async () => {
    const { owner, setStatus } = await running();
    const other = await registerOrganiser("other@example.com", "Other");
    await api().post("/events").set(bearer(other.token)).send(eventBody({ title: "Still On" }));
    await setStatus(owner.user._id, "deactivated");
    expect((await api().get("/events")).body.map((e: any) => e.title)).toEqual(["Still On"]);
    expect((await api().get("/events/mine").set(bearer(other.token))).status).toBe(200);
  });
});

describe("who may change a status", () => {
  it("only an admin, only to active or deactivated, and never to lock an admin out", async () => {
    const { setStatus, admin } = await platform();
    const owner = await registerOrganiser();
    expect((await api().put(`/admin/users/${owner.user._id}/status`).set(bearer(owner.token)).send({ status: "active" })).status).toBe(403);
    expect((await api().put(`/admin/users/${owner.user._id}/status`).send({ status: "deactivated" })).status).toBe(401);
    expect((await setStatus(owner.user._id, "pending")).status).toBe(400);
    expect((await setStatus("nonsense", "active")).status).toBe(404);
    const self = await setStatus(admin.user._id, "deactivated");
    expect(self.status).toBe(400);
    expect((await api().get("/admin/overview").set(bearer(admin.token))).status).toBe(200);
  });

  it("accounts made before activation existed stay active", async () => {
    const owner = await registerOrganiser();
    await userModel.collection.updateOne({ email: "owner@example.com" }, { $unset: { status: "" } });
    expect((await login("owner@example.com")).status).toBe(200);
    expect((await api().get("/events/mine").set(bearer(owner.token))).status).toBe(200);
  });

  it("a removed gate account loses access at once", async () => {
    const { owner, staff } = await running();
    const [member] = (await api().get("/users/staff").set(bearer(owner.token))).body;
    await api().delete(`/users/staff/${member._id}`).set(bearer(owner.token));
    expect((await api().get("/events/mine").set(bearer(staff.token))).status).toBe(401);
  });
});
