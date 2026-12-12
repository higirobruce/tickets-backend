import fs from "fs";
import path from "path";
import { describe, it, expect, vi } from "vitest";
import { userModel } from "../models/users";
import { ticketModel } from "../models/tickets";
import { MEMBER_RIGHTS, RIGHTS, Right, normaliseRights } from "../services/rights";
import { generateSalt, hashPassword } from "../services/users";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, openGates, seedDesk } from "./helpers";
import { mailbox } from "./mailbox";
import { emailModel } from "../models/emails";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const PASSWORD = "pw-123456";
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const FAKE = "0123456789abcdef01234567";

/**
 * Every request the server answers, and the rights that open it to a platform user. "public" takes no
 * login; "self" is open to anyone logged in; an empty list is for full admins only. A route that is not
 * listed here fails the first test below, so a new one cannot be added without deciding this.
 */
type Access = "public" | "self" | "organiser" | Right[];
const ROUTES: Record<string, Access> = {
  "GET /users": [],
  "GET /users/me": "self",
  "GET /users/staff": ["team.view"],
  "POST /users/staff": ["team.manage"], // and the right for the kind of account, tested apart
  "PUT /users/staff/:id/events": ["team.manage"],
  "PUT /users/staff/:id/desk": ["team.manage"],
  "PUT /users/staff/:id/profile": ["team.manage"],
  "POST /users/staff/:id/password": ["team.manage"], // and the right for the kind of account, tested apart
  "POST /users/:id/password": [],
  "DELETE /users/staff/:id": ["team.manage"],
  "GET /users/:id": [],
  "POST /users/forgot": "public",
  "POST /users/reset": "public",
  "POST /users/password": "self",
  "POST /users/login": "public",
  "POST /users/register": "public",
  "POST /users": [],

  "GET /events": "public",
  "GET /events/mine": ["events.view", "team.view", "payments.view"],
  "GET /events/assigned": ["scan", "desk"],
  "GET /events/:id": "public",
  "POST /events/:id/check": "public",
  "GET /events/:id/sellers": "public",
  "GET /events/:id/dashboard": ["events.view"],
  "POST /events/:id/complimentary": ["complimentary"],
  "GET /events/:id/tickets": ["attendees.view"],
  "GET /events/:id/tickets/printable": ["complimentary"],
  "POST /events/:id/tickets/print": ["complimentary"],
  "POST /events/:id/tickets/cancel": ["complimentary"],
  "GET /events/:id/tickets/:key/sms": ["attendees.view"],
  "POST /events/:id/tickets/:key/sms": ["attendees.manage"],
  "POST /events/:id/tickets/:key/email": ["attendees.manage"],
  "GET /events/:id/attendees.csv": ["attendees.view"],
  "POST /events/:id/broadcast": ["messages"],
  "POST /events/:id/status": ["events.manage"],
  "POST /events": ["events.manage"],
  "PUT /events/:id": ["events.manage"],

  "GET /events/:id/badge-setup": ["events.manage"],
  "PUT /events/:id/badge-zones": ["events.manage"],
  "PUT /events/:id/badge-roles": ["events.manage"],
  "POST /events/:id/badge-roles/copy": ["events.manage"],
  "POST /events/:id/badges": ["events.manage"],
  "POST /events/:id/badges/import": ["events.manage"],
  "GET /events/:id/badges": ["events.manage"],
  "GET /events/:id/badges/scans": ["events.manage"],
  "POST /events/:id/badges/pdf": ["events.manage"],
  "GET /events/:id/badges/:badgeId/preview": ["events.manage"],
  "PUT /events/:id/badges/:badgeId": ["events.manage"],
  "POST /events/:id/badges/:badgeId/photo": ["events.manage"],
  "DELETE /events/:id/badges/:badgeId/photo": ["events.manage"],
  "POST /events/:id/badges/:badgeId/revoke": ["events.manage"],
  "POST /events/:id/badges/:badgeId/restore": ["events.manage"],
  "POST /events/:id/badges/:badgeId/reissue": ["events.manage"],
  "DELETE /events/:id/badges/:badgeId": ["events.manage"],

  "GET /payments/providers": "public",
  "GET /payments/countries": "public",
  "POST /payments/start": "public",
  "POST /payments/lookup": "public",
  "POST /payments/:provider/callback": "public",
  "PUT /payments/:provider/callback": "public",
  "GET /payments/:refId": "public",

  "GET /tickets": [],
  "GET /tickets/show/:key": "public",
  "GET /tickets/validate/:key": "public",
  "GET /tickets/consume/:key": ["scan"],
  "POST /tickets/consume/:key": ["scan"],
  "GET /tickets/scan/:code": ["scan"],
  "POST /tickets/scan/:code": ["scan"],
  "GET /tickets/count": ["scan"],
  "GET /tickets/gate-pack": ["scan"],
  "POST /tickets/gate-sync": ["scan"],
  "GET /tickets/summary": [],
  "GET /tickets/:key": "public",

  "GET /admin/overview": ["organisers.view"],
  "PUT /admin/users/:id": [],
  "PUT /admin/users/:id/profile": ["organisers.manage"],
  "PUT /admin/users/:id/view-only": ["organisers.manage"],
  "PUT /admin/users/:id/status": ["organisers.manage", "team.manage"], // each only for its own accounts
  "GET /admin/payments": ["payments.view"],
  "GET /admin/payments.csv": ["payments.view"],
  "POST /admin/payments/:refId/verify": ["payments.manage"],
  "POST /admin/payments/:refId/release": ["payments.manage"],

  "GET /admin/sales-organisers": ["merchants.view", "team.view"],
  "GET /admin/merchants": ["merchants.view", "team.view"],
  "POST /admin/merchants": ["merchants.manage"],
  "PUT /admin/merchants/:id": ["merchants.manage"],
  "DELETE /admin/merchants/:id": ["merchants.manage"],
  "GET /admin/points-of-sale": ["merchants.view", "team.view"],
  "POST /admin/points-of-sale": ["merchants.manage"],
  "PUT /admin/points-of-sale/:id": ["merchants.manage"],
  "DELETE /admin/points-of-sale/:id": ["merchants.manage"],

  "GET /admin/platform-users": [],
  "POST /admin/platform-users": [],
  "PUT /admin/platform-users/:id": [],
  "POST /admin/platform-users/:id/invite": [],

  // An organiser's own people: for organisers alone, not for admins or platform users (tests/organiser-users.test.ts).
  "GET /organiser/users": "organiser",
  "POST /organiser/users": "organiser",
  "PUT /organiser/users/:id": "organiser",
  "PUT /organiser/users/:id/status": "organiser",
  "POST /organiser/users/:id/invite": "organiser",
  "DELETE /organiser/users/:id": "organiser",

  // An organiser's own points of sale and merchant codes: for organisers and their people holding the right (tests/sales-owners.test.ts).
  "GET /organiser/merchants": "organiser",
  "POST /organiser/merchants": "organiser",
  "PUT /organiser/merchants/:id": "organiser",
  "DELETE /organiser/merchants/:id": "organiser",
  "GET /organiser/points-of-sale": "organiser",
  "POST /organiser/points-of-sale": "organiser",
  "PUT /organiser/points-of-sale/:id": "organiser",
  "DELETE /organiser/points-of-sale/:id": "organiser",

  "GET /agent/desk": ["desk"],
  "GET /agent/payments": ["desk"],
  "POST /agent/payments/:refId/approve": ["desk"],
  "POST /agent/payments/:refId/reject": ["desk"],
  "POST /agent/payments/:refId/reverse": [],
  "POST /agent/register": ["desk"],

  "POST /sms/reports/:token": "public",
  "GET /badges/check/:token": "public",
  "POST /badges/scan": ["scan"],
  "GET /badges/:id/photo": ["scan", "events.manage"],
  "POST /uploads/posters": ["events.manage"],
};

/** The routes written in the source, as "METHOD /path". */
function declared() {
  const mounts: Record<string, string> = {
    routeUsers: "/users", routeEvents: "/events", routeEventBadges: "/events/:id", routePayments: "/payments",
    routeTickets: "/tickets", routeAdmin: "/admin", routeMerchants: "/admin", routePlatformUsers: "/admin/platform-users",
    routeAgent: "/agent", routeSms: "/sms", routeBadges: "/badges", routeUploads: "/uploads", routeOrganiserUsers: "/organiser/users",
  };
  const dir = path.join(__dirname, "..", "routes");
  const found: string[] = [];
  for (const file of fs.readdirSync(dir)) {
    const name = file.replace(/\.ts$/, "");
    expect(mounts, `${file} is not known to this test`).toHaveProperty(name);
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const [, method, route] of source.matchAll(/router\.(get|post|put|patch|delete)\(\s*["'`]([^"'`]*)["'`]/g)) {
      const full = `${mounts[name]}${route === "/" ? "" : route}`;
      // Merchants and points of sale share their routes, for the platform and for each organiser's own.
      const paths = name === "routeMerchants" ? ["/admin", "/organiser"].flatMap((base) => ["/merchants", "/points-of-sale"].map((p) => full.replace("/admin", base).replace("${kind.path}", p))) : [full];
      for (const p of paths) found.push(`${method.toUpperCase()} ${p}`);
    }
    if (name === "routeMerchants") for (const base of ["/admin", "/organiser"]) for (const p of ["/merchants", "/points-of-sale"]) for (const m of ["GET", "POST"]) found.push(`${m} ${base}${p}`);
  }
  return [...new Set(found)].sort();
}

async function platformUser(rights: Right[], email = "member@example.com") {
  const salt = generateSalt();
  await userModel.create({ firstName: "Pat", email, role: "platform", rights, status: "active", salt, password: hashPassword(PASSWORD, salt) });
  const res = await api().post("/users/login").send({ username: email, password: PASSWORD });
  return { token: res.body.token as string, user: res.body.user, set: (next: Right[]) => userModel.updateOne({ email }, { $set: { rights: next } }) };
}

async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const organiser = await registerOrganiser("one@example.com", "One");
  const event = (await api().post("/events").set(bearer(organiser.token)).send(eventBody({ title: "A" }))).body;
  await openGates();
  await ticketModel.create({ number: 1, qrCode: "x", event: dbId(event._id), phone: "25779000001", payment: { provider: "mock", amount: 5000, currency: "RWF", phone: "25779000001" }, buyer: { name: "Bea", email: "bea@example.com" }, ticketPackage: { ...event.packages[0], _id: dbId(event.packages[0]._id) } });
  return { admin, organiser, event };
}

/** The request for a route, aimed at the real event and otherwise at nothing, with an empty body. */
function call(key: string, event: any, token: string) {
  const [method, template] = key.split(" ");
  const url = template
    .replace("/events/:id", `/events/${event._id}`)
    .replace("/tickets/count", `/tickets/count?event=${event._id}`)
    .replace("/tickets/gate-pack", `/tickets/gate-pack?event=${event._id}`)
    .replace(":key", "99999999")
    .replace(":code", "99999999")
    .replace(/:(id|badgeId|refId)/g, FAKE);
  const req = (api() as any)[method.toLowerCase()](url).set(bearer(token));
  if (method === "GET" || method === "DELETE" || url === "/uploads/posters") return req;
  // The desk refuses a sale for no event, which would look the same as having no right.
  return req.send(url === "/agent/register" ? { eventId: event._id } : url === "/tickets/gate-sync" ? { event: event._id, admissions: [{ sid: "x".repeat(20), code: "ZZZZ9999" }] } : url === "/admin/users/" + FAKE + "/status" ? { status: "active" } : {});
}

const guarded = Object.entries(ROUTES).filter((entry): entry is [string, Right[]] => Array.isArray(entry[1]));

describe("a platform user gets what was given and nothing more", () => {
  it("every route the server has is accounted for", () => {
    expect(declared()).toEqual(Object.keys(ROUTES).sort());
  });

  it("with no rights, is refused by every route that is not public or their own", async () => {
    const { event } = await world();
    const member = await platformUser([]);
    const open: string[] = [];
    for (const [key] of guarded) {
      const { status } = await call(key, event, member.token);
      if (status !== 403) open.push(`${key} -> ${status}`);
    }
    expect(open).toEqual([]);
  });

  it("with each right alone, opens exactly the routes that right covers", async () => {
    const { event } = await world();
    const member = await platformUser([]);
    const wrong: string[] = [];
    for (const right of RIGHTS) {
      const held = normaliseRights([right])!;
      await member.set(held);
      for (const [key, rights] of guarded) {
        if (key === "POST /users/staff") continue; // takes two rights
        // Cancelled, edited or emptied by an earlier right, the answer is still not "no access".
        const { status } = await call(key, event, member.token);
        const expected = rights.some((r) => held.includes(r));
        if ((status !== 403) !== expected) wrong.push(`${right}: ${key} -> ${status}, expected ${expected ? "open" : "refused"}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 120000);

  it("full admins are refused nothing", async () => {
    const { admin, event } = await world();
    const refused: string[] = [];
    for (const [key] of guarded) if ((await call(key, event, admin.token)).status === 403) refused.push(key);
    expect(refused).toEqual([]);
  });

  it("a right brings what it needs, and unknown rights are not accepted", () => {
    expect(normaliseRights(["complimentary"])).toEqual(["events.view", "attendees.view", "complimentary"]);
    expect(normaliseRights(["team.manage", "team.manage"])).toEqual(["team.view", "team.manage"]);
    expect(normaliseRights(["everything"])).toBeNull();
    expect(normaliseRights("scan")).toBeNull();
  });
});

describe("the finer limits within a right", () => {
  const staffBody = async (role: "staff" | "agent", email: string) => ({ firstName: "New", email, password: PASSWORD, role, ...(role === "agent" && (await seedDesk())) });

  it("managing gate staff also takes scanning, and managing agents also takes confirming payments", async () => {
    const { admin } = await world();
    const gate = (await api().post("/users/staff").set(bearer(admin.token)).send(await staffBody("staff", "gate1@example.com"))).body._id;
    const agent = (await api().post("/users/staff").set(bearer(admin.token)).send(await staffBody("agent", "agent1@example.com"))).body._id;
    const member = await platformUser(["team.view"]);
    let n = 0;
    const tries = async (kind: "staff" | "agent", id: string) => [
      (await api().post("/users/staff").set(bearer(member.token)).send(await staffBody(kind, `new${++n}@example.com`))).status,
      (await api().put(`/users/staff/${id}/profile`).set(bearer(member.token)).send({ firstName: "Changed" })).status,
      (await api().put(`/users/staff/${id}/events`).set(bearer(member.token)).send({ events: [] })).status,
      (await api().put(`/admin/users/${id}/status`).set(bearer(member.token)).send({ status: "deactivated" })).status,
    ];
    const none = [403, 403, 403, 403];
    const all = [201, 200, 200, 200];

    await member.set(["team.view", "team.manage"]);
    expect(await tries("staff", gate)).toEqual(none);
    expect(await tries("agent", agent)).toEqual(none);

    await member.set(["team.view", "team.manage", "scan"]);
    expect(await tries("staff", gate)).toEqual(all);
    expect(await tries("agent", agent)).toEqual(none);

    await member.set(["team.view", "team.manage", "desk"]);
    expect(await tries("staff", gate)).toEqual(none);
    expect((await api().delete(`/users/staff/${gate}`).set(bearer(member.token))).status).toBe(403);
    expect(await tries("agent", agent)).toEqual(all);
    expect((await api().delete(`/users/staff/${agent}`).set(bearer(member.token))).status).toBe(200);

    // Having the right to do the work without the right to manage the team changes nothing.
    await member.set(["team.view", "scan", "desk"]);
    expect(await tries("staff", gate)).toEqual(none);
  });

  it("activates and deactivates only the accounts their rights cover, never admins or other platform users", async () => {
    const { admin, organiser } = await world();
    const other = await platformUser(["events.view"], "other@example.com");
    const member = await platformUser(["organisers.view", "organisers.manage"]);
    const status = async (id: string) => (await api().put(`/admin/users/${id}/status`).set(bearer(member.token)).send({ status: "deactivated" })).status;
    expect(await status(admin.user._id)).toBe(403);
    expect(await status(other.user._id)).toBe(403);
    expect(await status(member.user._id)).toBe(403);
    expect(await status(organiser.user._id)).toBe(200);

    await member.set(["team.view", "team.manage", "scan", "desk"]);
    expect(await status(organiser.user._id)).toBe(403);
    expect(await status(admin.user._id)).toBe(403);
    expect(await status(other.user._id)).toBe(403);
  });

  it("edits an organiser's names, but not the email or phone number their password can be reset through", async () => {
    const { organiser } = await world();
    const member = await platformUser(["organisers.view", "organisers.manage"]);
    const save = (body: object) => api().put(`/admin/users/${organiser.user._id}/profile`).set(bearer(member.token)).send(body);
    const same = { email: "one@example.com", phoneNumber: { countryCode: "250", phone: "788111222" } };
    expect((await save({ organisation: "Renamed", ...same })).status).toBe(200);
    expect((await save({ email: "mine@example.com" })).status).toBe(403);
    expect((await save({ phoneNumber: { countryCode: "257", phone: "79999999" } })).status).toBe(403);
    expect((await save({ phoneNumber: null })).status).toBe(403);
    const saved: any = await userModel.findOne({ role: "organiser" });
    expect([saved.organisation, saved.email, saved.phoneNumber.phone]).toEqual(["Renamed", "one@example.com", "788111222"]);
  });

  it("shows money only with the revenue right, and buyers only with the attendees right", async () => {
    const { event } = await world();
    await ticketModel.updateMany({}, { $set: { status: "paid" } });
    const member = await platformUser(["events.view"]);
    const get = async (url: string) => await api().get(url).set(bearer(member.token));
    const text = async (url: string) => JSON.stringify((await get(url)).body);

    const plain = (await get(`/events/${event._id}/dashboard`)).body;
    expect(plain.totals).not.toHaveProperty("revenue");
    expect(plain.byPackage.some((row: any) => "revenue" in row)).toBe(false);
    expect(plain.recent).toEqual([]);
    expect(JSON.stringify(plain)).not.toContain("bea@example.com");

    await member.set(normaliseRights(["attendees.view"])!);
    for (const url of [`/events/${event._id}/dashboard`, `/events/${event._id}/tickets`]) {
      expect(await text(url)).toContain("bea@example.com");
      expect(await text(url)).not.toContain('"amount"');
    }
    expect((await get(`/events/${event._id}/attendees.csv`)).text).not.toContain("5000");

    await member.set(normaliseRights(["attendees.view", "revenue"])!);
    expect((await get(`/events/${event._id}/dashboard`)).body.totals).toHaveProperty("revenue");
    expect(await text(`/events/${event._id}/tickets`)).toContain('"amount":5000');
    expect((await get(`/events/${event._id}/attendees.csv`)).text).toContain("5000");

    await member.set(["organisers.view"]);
    const overview = (await get("/admin/overview")).body;
    expect(overview.totals).not.toHaveProperty("revenue");
    expect(overview.organisers.some((row: any) => "revenue" in row)).toBe(false);
  });

  it("removing a right or deactivating the person takes effect on their next request", async () => {
    const { admin, event } = await world();
    const member = await platformUser(["events.view"]);
    const open = async () => (await api().get(`/events/${event._id}/dashboard`).set(bearer(member.token))).status;
    expect(await open()).toBe(200);
    await member.set(["payments.view"]);
    expect(await open()).toBe(403);
    await member.set(["events.view"]);
    await api().put(`/admin/users/${member.user._id}/status`).set(bearer(admin.token)).send({ status: "deactivated" });
    expect(await open()).toBe(401);
  });

  it("keeps an event on sale when the platform user who created it is deactivated", async () => {
    const { admin } = await world();
    const member = await platformUser(["events.view", "events.manage"]);
    const made = (await api().post("/events").set(bearer(member.token)).send(eventBody({ title: "Made by staff" }))).body;
    await api().put(`/admin/users/${member.user._id}/status`).set(bearer(admin.token)).send({ status: "deactivated" });
    const listed = (await api().get(`/events/${made._id}`)).body;
    expect(listed.title).toBe("Made by staff");
    expect(listed.offSale).toBeFalsy();
  });
});

describe("adding a platform user", () => {
  const mail = mailbox();
  const body = { firstName: "Aline", lastName: "N", email: "aline@example.com", rights: ["attendees.manage"] };

  it("is for full admins, emails a link to choose a password, and records who changed the rights", async () => {
    const { admin } = await world();
    const add = (over: object = {}) => api().post("/admin/platform-users").set(bearer(admin.token)).send({ ...body, ...over });
    expect((await add()).status).toBe(409); // no email, no invitation, no account
    mail.on();
    try {
      await mail.flush();
      mail.reset();
      expect((await add({ rights: [] })).status).toBe(400);
      expect((await add({ rights: ["everything"] })).status).toBe(400);
      expect((await add({ email: "ADMIN@example.com" })).status).toBe(409);

      const made = await add();
      expect(made.status).toBe(201);
      expect(made.body.rights).toEqual(["events.view", "attendees.view", "attendees.manage"]);
      expect(made.body.invitePending).toBe(true);
      expect(made.body.changed.by).toBe("Gate Staff");
      for (const secret of ["password", "salt", "reset", "accessHistory"]) expect(made.body).not.toHaveProperty(secret);

      await mail.flush();
      expect(mail.sent).toHaveLength(1);
      expect(mail.sent[0].to).toBe("aline@example.com");
      const token = mail.sent[0].text.match(/reset\?token=([0-9a-f]+)&invite=1/)![1];
      // The link is not kept once it has gone.
      expect(JSON.stringify(await emailModel.find().lean())).not.toContain(token);

      expect((await api().post("/users/reset").send({ token, password: "chosen-pw-1" })).status).toBe(200);
      const login = await api().post("/users/login").send({ username: "aline@example.com", password: "chosen-pw-1" });
      expect(login.body.user.role).toBe("platform");
      expect(login.body.user.rights).toEqual(["events.view", "attendees.view", "attendees.manage"]);

      const id = made.body._id;
      const [listed] = (await api().get("/admin/platform-users").set(bearer(admin.token))).body;
      expect(listed.invitePending).toBe(false);
      expect((await api().post(`/admin/platform-users/${id}/invite`).set(bearer(admin.token))).status).toBe(409);

      const changed = await api().put(`/admin/platform-users/${id}`).set(bearer(admin.token)).send({ ...body, rights: ["scan"] });
      expect(changed.body.rights).toEqual(["scan"]);
      const saved: any = await userModel.findOne({ email: "aline@example.com" });
      expect(saved.accessHistory.map((h: any) => [...h.rights])).toEqual([["events.view", "attendees.view", "attendees.manage"], ["scan"]]);

      // Made into something else, an account keeps no rights.
      await api().put(`/admin/users/${id}`).set(bearer(admin.token)).send({ role: "staff" });
      expect(((await userModel.findOne({ email: "aline@example.com" })) as any).rights ?? []).toEqual([]);
    } finally {
      mail.off();
    }
  });
});

/**
 * An organiser's own people hold only what the organiser gave them, and only for that organiser's events. Which
 * routes a member may ever reach: nothing that is platform-wide.
 */
const platformWide = (key: string) =>
  /^\w+ \/(admin|agent)\b/.test(key) ||
  ["GET /users", "GET /users/:id", "POST /users", "POST /users/:id/password", "GET /tickets", "GET /tickets/summary"].includes(key);

async function memberOf(organiser: { user: any }, rights: Right[], email = "worker@example.com") {
  const salt = generateSalt();
  await userModel.create({ firstName: "Wale", email, role: "member", organiser: dbId(organiser.user._id), rights, status: "active", salt, password: hashPassword(PASSWORD, salt) });
  const res = await api().post("/users/login").send({ username: email, password: PASSWORD });
  return { token: res.body.token as string, user: res.body.user, set: (next: Right[]) => userModel.updateOne({ email }, { $set: { rights: next } }) };
}

describe("an organiser's member gets what was given, on that organiser's events only", () => {
  it("with no rights, is refused by every route that is not public or their own", async () => {
    const { organiser, event } = await world();
    const member = await memberOf(organiser, []);
    const open: string[] = [];
    for (const [key] of guarded) {
      const { status } = await call(key, event, member.token);
      if (status !== 403) open.push(`${key} -> ${status}`);
    }
    expect(open).toEqual([]);
  }, 120000);

  it("with each right alone, opens exactly the routes that right covers, never a platform-wide one", async () => {
    const { organiser, event } = await world();
    const member = await memberOf(organiser, []);
    const wrong: string[] = [];
    for (const right of MEMBER_RIGHTS) {
      const held = normaliseRights([right], MEMBER_RIGHTS)!;
      await member.set(held);
      for (const [key, rights] of guarded) {
        if (key === "POST /users/staff") continue; // takes two rights
        const { status } = await call(key, event, member.token);
        const expected = !platformWide(key) && rights.some((r) => held.includes(r) && MEMBER_RIGHTS.includes(r));
        if ((status !== 403) !== expected) wrong.push(`${right}: ${key} -> ${status}, expected ${expected ? "open" : "refused"}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 240000);

  it("holds no right an organiser cannot give, whatever the database says", async () => {
    const { organiser, event } = await world();
    const member = await memberOf(organiser, ["organisers.view", "payments.view", "merchants.view", "desk", "events.view"] as Right[]);
    const opened: string[] = [];
    for (const [key] of guarded) {
      if (key === "POST /users/staff") continue;
      const { status } = await call(key, event, member.token);
      if (status !== 403 && platformWide(key)) opened.push(key);
    }
    expect(opened).toEqual([]);
  }, 120000);

  it("is refused every request about another organiser's event, whatever rights they hold", async () => {
    const { event } = await world();
    const other = await registerOrganiser("two@example.com", "Two");
    const member = await memberOf(other, [...MEMBER_RIGHTS]);
    const open: string[] = [];
    for (const [key] of guarded) {
      if (!/\/events\/:id|\/tickets\/(count|gate-pack|gate-sync)/.test(key)) continue;
      const { status } = await call(key, event, member.token);
      if (status !== 403) open.push(`${key} -> ${status}`);
    }
    expect(open).toEqual([]);
    expect((await api().get("/events/mine").set(bearer(member.token))).body).toEqual([]);
  }, 120000);
});
