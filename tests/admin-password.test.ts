import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { userModel } from "../models/users";
import { emailModel } from "../models/emails";
import { generateSalt, hashPassword } from "../services/users";
import { api, dbId, registerAndLogin, registerOrganiser, seedDesk } from "./helpers";
import { mailbox } from "./mailbox";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";
const NEW = "brand-new-pw";
const login = async (email: string, password = PASSWORD) => api().post("/users/login").send({ username: email, password });
const mail = mailbox();
beforeAll(() => mail.on());
afterAll(() => mail.off());
beforeEach(() => mail.reset());

async function platformUser(rights: string[], email = "member@example.com") {
  const salt = generateSalt();
  const made = await userModel.create({ firstName: "Pat", email, role: "platform", rights, status: "active", salt, password: hashPassword(PASSWORD, salt) });
  return { id: String(made._id), token: (await login(email)).body.token as string };
}

async function team() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com", "Owner");
  const other = await registerOrganiser("other@example.com", "Other");
  const add = async (token: string, email: string, role?: "agent") => {
    const res = await api().post("/users/staff").set(bearer(token)).send({ firstName: "Gate", email, password: PASSWORD, ...(role ? { role, ...(await seedDesk()) } : {}) });
    expect(res.status).toBe(201);
    return dbId(res.body._id) as string;
  };
  return { admin, owner, other, add };
}

const setFor = (token: string, id: string, body: object, path = "/users/staff") => api().post(`${path}/${id}/password`).set(bearer(token)).send(body);

describe("an admin gives someone a new password", () => {
  it("a typed password works at once, the old one does not, and it is never sent back", async () => {
    const { admin, owner, add } = await team();
    const id = await add(owner.token, "gate@example.com");
    const res = await setFor(owner.token, id, { password: NEW });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(JSON.stringify(res.body)).not.toContain(NEW);
    expect((await login("gate@example.com")).status).toBe(401);
    expect((await login("gate@example.com", NEW)).status).toBe(200);
    // An admin can do the same for anyone's staff.
    expect((await setFor(admin.token, id, { password: "another-one" })).status).toBe(200);
    expect((await login("gate@example.com", "another-one")).status).toBe(200);
  });

  it("can have one made: readable, shown once, and not kept by anything that can be cached", async () => {
    const { owner, add } = await team();
    const id = await add(owner.token, "gate@example.com");
    const res = await setFor(owner.token, id, { generate: true });
    expect(res.status).toBe(200);
    expect(res.body.password).toMatch(/^[a-km-z2-9]{4}-[a-km-z2-9]{4}-[a-km-z2-9]{4}$/);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect((await login("gate@example.com", res.body.password)).status).toBe(200);
    const again = await setFor(owner.token, id, { generate: true });
    expect(again.body.password).not.toBe(res.body.password);
  });

  it("asks for a usable password: typed long enough, or one made", async () => {
    const { owner, add } = await team();
    const id = await add(owner.token, "gate@example.com");
    expect((await setFor(owner.token, id, {})).status).toBe(400);
    expect((await setFor(owner.token, id, { password: "short" })).status).toBe(400);
    expect((await setFor(owner.token, id, { password: "x".repeat(129) })).status).toBe(400);
    expect((await setFor(owner.token, id, { password: 123456 as any })).status).toBe(400);
    expect((await login("gate@example.com")).status).toBe(200); // nothing changed
  });

  it("ends the logins made before it, and only for that person; changing your own password keeps yours", async () => {
    const { owner, add } = await team();
    const id = await add(owner.token, "gate@example.com");
    const before = (await login("gate@example.com")).body.token as string;
    const bystander = (await login("owner@example.com")).body.token as string;
    expect((await api().get("/users/me").set(bearer(before))).status).toBe(200);
    // Logins are stamped to the second, and so is the change.
    await new Promise((r) => setTimeout(r, 1100));
    await setFor(owner.token, id, { password: NEW });
    const refused = await api().get("/users/me").set(bearer(before));
    expect(refused.status).toBe(401);
    expect(refused.body.accountBlocked).toBe(true);
    expect((await api().get("/users/me").set(bearer(bystander))).status).toBe(200);
    const after = (await login("gate@example.com", NEW)).body.token as string;
    expect((await api().get("/users/me").set(bearer(after))).status).toBe(200);
    // Choosing a new password for yourself is not this, and your own session carries on.
    await new Promise((r) => setTimeout(r, 1100));
    expect((await api().post("/users/password").set(bearer(after)).send({ current: NEW, password: "my-own-choice" })).status).toBe(200);
    expect((await api().get("/users/me").set(bearer(after))).status).toBe(200);
  });

  it("emails them that it changed, without the password", async () => {
    const { owner, add } = await team();
    const id = await add(owner.token, "gate@example.com");
    await mail.flush();
    mail.reset();
    const res = await setFor(owner.token, id, { generate: true });
    await mail.flush();
    expect(mail.sent).toHaveLength(1);
    const message = mail.sent[0];
    expect(message.to).toBe("gate@example.com");
    expect(message.subject).toMatch(/password was changed|mot de passe/);
    expect(`${message.text}${message.html}`).not.toContain(res.body.password);
    expect(`${message.text}${message.html}`).not.toContain(NEW);
    expect((await emailModel.findOne({ kind: "password-changed" }).lean())?.status).toBe("sent");
  });

  it("is told in the language the person last used, else by their phone", async () => {
    const { owner, add } = await team();
    const id = await add(owner.token, "gate@example.com");
    await userModel.updateOne({ _id: id }, { $set: { language: "en" } });
    await mail.flush();
    mail.reset();
    await setFor(owner.token, id, { password: NEW });
    await mail.flush();
    expect(mail.sent[0].subject).toBe("Your TikEventz password was changed");
  });

  it("also spends a reset link or invitation that was waiting", async () => {
    const { admin } = await team();
    const salt = generateSalt();
    const invited: any = await userModel.create({ firstName: "Ina", email: "ina@example.com", role: "platform", rights: ["scan"], status: "active", salt, password: hashPassword("whatever-123", salt), invitePending: true, reset: { hash: "x", expires: new Date(Date.now() + 1e6) } });
    expect((await setFor(admin.token, String(invited._id), { password: NEW }, "/users")).status).toBe(200);
    const saved: any = await userModel.findById(invited._id).lean();
    expect(saved.reset).toBeUndefined();
    expect(saved.invitePending).toBeUndefined();
    expect(String(saved.passwordSet.by)).toBeTruthy();
    expect((await login("ina@example.com", NEW)).status).toBe(200);
  });

  it("records who set it, and keeps that out of everything the API sends", async () => {
    const { admin, owner, add } = await team();
    const id = await add(owner.token, "gate@example.com");
    await setFor(owner.token, id, { password: NEW });
    const saved: any = await userModel.findById(id).lean();
    expect(String(saved.passwordSet.by)).toBe(String((await userModel.findOne({ email: "owner@example.com" }))!._id));
    const staff = await api().get("/users/staff").set(bearer(owner.token));
    expect(JSON.stringify(staff.body)).not.toContain("passwordSet");
    const as = (await login("gate@example.com", NEW)).body;
    expect(JSON.stringify(as)).not.toContain("passwordSet");
    expect(JSON.stringify((await api().get("/users").set(bearer(admin.token))).body)).not.toContain("passwordSet");
    await setFor(admin.token, String((await userModel.findOne({ email: "owner@example.com" }))!._id), { password: NEW }, "/users");
    expect(JSON.stringify((await api().get("/admin/overview").set(bearer(admin.token))).body)).not.toContain("passwordSet");
  });
});

describe("who may give whom a password", () => {
  it("an organiser: their own gate staff only", async () => {
    const { owner, other, add } = await team();
    const mine = await add(owner.token, "mine@example.com");
    const theirs = await add(other.token, "theirs@example.com");
    expect((await setFor(owner.token, mine, { password: NEW })).status).toBe(200);
    expect((await setFor(owner.token, theirs, { password: NEW })).status).toBe(404);
    expect((await login("theirs@example.com")).status).toBe(200);
    // Not themselves, another organiser, or an admin, by either address.
    const ownerId = String((await userModel.findOne({ email: "owner@example.com" }))!._id);
    expect((await setFor(owner.token, ownerId, { password: NEW })).status).toBe(404);
    expect((await setFor(owner.token, ownerId, { password: NEW }, "/users")).status).toBe(403);
    expect((await login("owner@example.com")).status).toBe(200);
  });

  it("gate staff and agents cannot give anyone one", async () => {
    const { owner, add } = await team();
    await add(owner.token, "gate@example.com");
    const gate = (await login("gate@example.com")).body.token;
    const id = await add(owner.token, "gate2@example.com");
    expect((await setFor(gate, id, { password: NEW })).status).toBe(403);
  });

  it("a full admin: organisers and platform users, but never another admin", async () => {
    const { admin } = await team();
    const owner = String((await userModel.findOne({ email: "owner@example.com" }))!._id);
    const member = await platformUser(["scan"]);
    expect((await setFor(admin.token, owner, { password: NEW }, "/users")).status).toBe(200);
    expect((await login("owner@example.com", NEW)).status).toBe(200);
    expect((await setFor(admin.token, member.id, { password: NEW }, "/users")).status).toBe(200);
    expect((await login("member@example.com", NEW)).status).toBe(200);
    const adminId = String((await userModel.findOne({ email: "admin@example.com" }))!._id);
    expect((await setFor(admin.token, adminId, { password: NEW }, "/users")).status).toBe(404);
    expect((await login("admin@example.com")).status).toBe(200);
    expect((await setFor(admin.token, "0123456789abcdef01234567", { password: NEW }, "/users")).status).toBe(404);
    expect((await setFor(admin.token, "not-an-id", { password: NEW }, "/users")).status).toBe(404);
  });

  it("a platform user: gate staff with team and scan, agents with team and desk, and nobody else", async () => {
    const { admin, owner, add } = await team();
    const gate = await add(owner.token, "gate@example.com");
    const agent = await add(admin.token, "agent@example.com", "agent");
    const ownerId = String((await userModel.findOne({ email: "owner@example.com" }))!._id);
    const member = await platformUser(["team.view", "team.manage"]);
    expect((await setFor(member.token, gate, { password: NEW })).status).toBe(403);
    expect((await setFor(member.token, agent, { password: NEW })).status).toBe(403);
    await userModel.updateOne({ email: "member@example.com" }, { $set: { rights: ["team.view", "team.manage", "events.view", "scan"] } });
    expect((await setFor(member.token, gate, { password: NEW })).status).toBe(200);
    expect((await setFor(member.token, agent, { password: NEW })).status).toBe(403);
    await userModel.updateOne({ email: "member@example.com" }, { $set: { rights: ["team.view", "team.manage", "desk"] } });
    expect((await setFor(member.token, agent, { password: NEW })).status).toBe(200);
    // Organisers' and platform users' passwords are for full admins; no right opens them.
    expect((await setFor(member.token, ownerId, { password: NEW }, "/users")).status).toBe(403);
    expect((await setFor(member.token, member.id, { password: NEW }, "/users")).status).toBe(403);
    // Someone holding only the right to scan, without the team, can do nothing here.
    await userModel.updateOne({ email: "member@example.com" }, { $set: { rights: ["scan", "desk"] } });
    expect((await setFor(member.token, gate, { password: NEW })).status).toBe(403);
  });
});
