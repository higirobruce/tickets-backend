import { describe, it, expect, vi } from "vitest";
import { api, registerOrganiser, registerAndLogin, eventBody, dbId } from "./helpers";
import { badgeModel } from "../models/badges";
import { eventModel } from "../models/events";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** An organiser with two events, a rival with one, and an admin. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com", "Rival");
  const make = async (token: string, title: string) => (await api().post("/events").set(bearer(token)).send(eventBody({ title }))).body;
  const event = await make(owner.token, "Buja Fest 2025");
  const next = await make(owner.token, "Buja Fest 2026");
  const theirs = await make(rival.token, "Rival Night");
  const base = (e: any) => `/events/${e._id}`;
  const setup = async (e = event, token = owner.token) => (await api().get(`${base(e)}/badge-setup`).set(bearer(token))).body;
  /** The event's roles as the page would send them back, changed by `change`. */
  const save = async (change: (roles: any[]) => any[], e = event, token = owner.token) => {
    const roles = change((await setup(e, token)).roles.map(({ key, label, code, color, zones }: any) => ({ key, label, code, color, zones })));
    return api().put(`${base(e)}/badge-roles`).set(bearer(token)).send({ roles });
  };
  const addBadge = (e: any, fullName: string, role: string, token = owner.token) => api().post(`${base(e)}/badges`).set(bearer(token)).send({ fullName, role });
  return { admin, owner, rival, event, next, theirs, base, setup, save, addBadge };
}

const MEDICAL = { label: "Medical", zones: ["First aid tent"], color: "#00838F" };

describe("an event's own roles", () => {
  it("start as the six defaults, and an event is untouched until the organiser changes them", async () => {
    const w = await world();
    const s = await w.setup();
    expect(s.custom).toBe(false);
    expect(s.roles.map((r: any) => r.key)).toEqual(["security", "media", "protocol", "promoters", "agents", "gate"]);
    expect(s.limits.roles).toBe(20);
    expect(s.limits.colors.length).toBeGreaterThan(5);
  });

  it("can have more: a new role gets its own key, a free code, a readable text colour and its own staff IDs", async () => {
    const w = await world();
    const saved = await w.save((roles) => [...roles, MEDICAL]);
    expect(saved.status).toBe(200);
    expect(saved.body.custom).toBe(true);
    const medical = saved.body.roles.find((r: any) => r.label === "Medical");
    expect(medical.key).toMatch(/^r[0-9a-f]{8}$/);
    expect(medical.code).toBe("MEI"); // MED belongs to Media
    expect(medical.ink).toBe("#FFFFFF");
    expect(medical.zones).toEqual(["First aid tent"]);
    expect(saved.body.counts[medical.key]).toEqual({ active: 0, revoked: 0 });

    const badge = await w.addBadge(w.event, "Dr. Aline", medical.key);
    expect(badge.status).toBe(201);
    expect(badge.body.staffId).toBe("BF25-MEI-0001");
    expect(badge.body.roleLabel).toBe("Medical");
    expect(badge.body.zones).toEqual(["First aid tent"]);
    expect((await w.addBadge(w.event, "Dr. Ben", medical.key)).body.staffId).toBe("BF25-MEI-0002");
    expect((await w.addBadge(w.event, "Gate one", "gate")).body.staffId).toBe("BF25-GSC-0001");
    // Another event does not have it.
    expect((await w.addBadge(w.next, "Nobody", medical.key)).status).toBe(400);
    expect((await w.setup(w.next)).custom).toBe(false);
  });

  it("choose the text colour that reads on the band, keep a light band's dark text, and take a code of three letters", async () => {
    const w = await world();
    const saved = await w.save((roles) => [...roles, { label: "Sponsors", color: "#f5a623", code: "spo" }, { label: "Artists", color: "#212121" }]);
    const sponsors = saved.body.roles.find((r: any) => r.label === "Sponsors");
    expect(sponsors).toMatchObject({ code: "SPO", color: "#F5A623", ink: "#2D0A3F" });
    expect(saved.body.roles.find((r: any) => r.label === "Artists")).toMatchObject({ code: "ART", ink: "#FFFFFF" });
  });

  it("can be renamed and recoloured, and a role with badges keeps its code and cannot be removed", async () => {
    const w = await world();
    await w.addBadge(w.event, "Guard", "security");
    const renamed = await w.save((roles) => roles.map((r) => (r.key === "security" ? { ...r, label: "Site guards", code: "ZZZ", color: "#455A64" } : r)));
    expect(renamed.status).toBe(200);
    const guards = renamed.body.roles.find((r: any) => r.key === "security");
    expect(guards).toMatchObject({ label: "Site guards", code: "SEC", color: "#455A64" }); // printed IDs keep SEC
    expect(renamed.body.counts.security.active).toBe(1);

    const removed = await w.save((roles) => roles.filter((r) => r.key !== "security"));
    expect(removed.status).toBe(400);
    expect(removed.body.errorMessage).toMatch(/has badges/);
    // A role nobody holds can go.
    expect((await w.save((roles) => roles.filter((r) => r.key !== "media"))).body.roles.map((r: any) => r.key)).not.toContain("media");
  });

  it("refuse what cannot work", async () => {
    const w = await world();
    const bad = async (change: (roles: any[]) => any[], message: RegExp) => {
      const res = await w.save(change);
      expect(res.status).toBe(400);
      expect(res.body.errorMessage).toMatch(message);
    };
    await bad((r) => [...r, { label: "security", color: "#C62828" }], /Two roles are called/);
    await bad((r) => [...r, { label: "  ", color: "#C62828" }], /name/);
    await bad((r) => [...r, { label: "Fine", color: "red" }], /colour/);
    await bad((r) => [...r, { label: "Fine", code: "AB" }], /three letters/);
    await bad((r) => [...r, { label: "Fine", code: "sec" }], /used by two roles/);
    await bad((r) => [...r, { key: "nope", label: "Fine" }], /Choose a role/);
    await bad((r) => [...r, { label: "Fine", zones: "x" }], /Zones/);
    await bad((r) => [...r, ...Array.from({ length: 15 }, (_, i) => ({ label: `Extra ${i}` }))], /up to 20/);
    await bad(() => [], /list of roles/);
    expect((await api().put(`${w.base(w.event)}/badge-roles`).set(bearer(w.owner.token)).send({})).status).toBe(400);
    expect((await w.setup()).custom).toBe(false);
  });

  it("are the organiser's alone", async () => {
    const w = await world();
    const send = (token: string, e: any) => api().put(`${w.base(e)}/badge-roles`).set(bearer(token)).send({ roles: [{ label: "X" }] });
    expect((await send(w.rival.token, w.event)).status).toBe(403);
    expect((await api().put(`${w.base(w.event)}/badge-roles`).send({ roles: [] })).status).toBe(401);
    expect((await send(w.admin.token, w.event)).status).toBe(200);
  });

  it("show on the public badge check, the print-out, the import and the scan list", async () => {
    const w = await world();
    const medical = (await w.save((roles) => [...roles, MEDICAL])).body.roles.find((r: any) => r.label === "Medical");
    const badge = (await w.addBadge(w.event, "Dr. Aline", medical.key)).body;
    const token = (await badgeModel.findById(dbId(badge._id)))!.token;
    const check = (await api().get(`/badges/check/${token}`)).body;
    expect(check).toMatchObject({ valid: true, roleLabel: "Medical", color: "#00838F", ink: "#FFFFFF" });

    const pdf = await api().post(`${w.base(w.event)}/badges/pdf`).set(bearer(w.owner.token)).send({ role: medical.key });
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toMatch(/pdf/);

    const csv = "Full name,Role,Organisation\nBea,Medical,Red Cross\nCal,medic code MEI,\nDan,Pilot,\n";
    const dry = (await api().post(`${w.base(w.event)}/badges/import`).set(bearer(w.owner.token)).send({ csv, dryRun: true })).body;
    expect(dry.rows[0]).toMatchObject({ role: medical.key, roleLabel: "Medical" });
    expect(dry.rows[1].error).toMatch(/is not a role/);
    expect(dry.rows[2].error).toMatch(/Medical/); // the event's own roles are listed
    const listed = (await api().get(`${w.base(w.event)}/badges?role=${medical.key}`).set(bearer(w.owner.token))).body;
    expect(listed.total).toBe(1);
  });

  it("let a badge move to a new role, which gives it a new ID and a new code", async () => {
    const w = await world();
    const medical = (await w.save((roles) => [...roles, MEDICAL])).body.roles.find((r: any) => r.label === "Medical");
    const badge = (await w.addBadge(w.event, "Dr. Aline", "security")).body;
    const moved = await api().put(`${w.base(w.event)}/badges/${badge._id}`).set(bearer(w.owner.token)).send({ role: medical.key });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ replaced: true, roleLabel: "Medical" });
    expect(moved.body.staffId).toMatch(/-MEI-0001$/);
  });

  it("keep their zones editable the old way, and stay out of the public event", async () => {
    const w = await world();
    const medical = (await w.save((roles) => [...roles, MEDICAL])).body.roles.find((r: any) => r.label === "Medical");
    const put = await api().put(`${w.base(w.event)}/badge-zones`).set(bearer(w.owner.token)).send({ zones: { [medical.key]: ["Tent A", "Tent B"], media: ["Press area"] } });
    expect(put.status).toBe(200);
    expect(put.body.roles.find((r: any) => r.key === medical.key).zones).toEqual(["Tent A", "Tent B"]);
    expect(put.body.roles.find((r: any) => r.key === "media").zones).toEqual(["Press area"]);
    expect((await api().put(`${w.base(w.event)}/badge-zones`).set(bearer(w.owner.token)).send({ zones: { pilot: ["x"] } })).status).toBe(400);
    const publicEvent = (await api().get(`/events/${w.event._id}`)).body;
    expect(publicEvent).not.toHaveProperty("badgeRoles");
    expect(publicEvent).not.toHaveProperty("badgeZones");
  });
});

describe("copying roles from another event", () => {
  it("adds the roles the event lacks and gives a matching role the other's colour and zones, taking nothing away", async () => {
    const w = await world();
    // The first event has its own list: Medical, and Security with other zones and colour.
    await w.save((roles) => [...roles.map((r) => (r.key === "security" ? { ...r, color: "#212121", zones: ["Main gate", "Car park"] } : r)), MEDICAL, { label: "Artists" }]);
    // The second event keeps Media with its own zones and adds a role of its own, which holds a badge.
    await w.save((roles) => [...roles, { label: "Volunteers", code: "VOL" }], w.next);
    const volunteers = (await w.setup(w.next)).roles.find((r: any) => r.label === "Volunteers");
    await w.addBadge(w.next, "Vera", volunteers.key);

    const copied = await api().post(`${w.base(w.next)}/badge-roles/copy`).set(bearer(w.owner.token)).send({ from: w.event._id });
    expect(copied.status).toBe(200);
    const roles = copied.body.roles;
    expect(roles.find((r: any) => r.key === "security")).toMatchObject({ color: "#212121", zones: ["Main gate", "Car park"], code: "SEC" });
    expect(roles.find((r: any) => r.label === "Volunteers").key).toBe(volunteers.key); // kept, with its badge
    expect(copied.body.counts[volunteers.key].active).toBe(1);
    const medical = roles.find((r: any) => r.label === "Medical");
    expect(medical).toMatchObject({ zones: ["First aid tent"], color: "#00838F" });
    expect(roles.find((r: any) => r.label === "Artists")).toBeTruthy();
    // New roles have keys of their own and codes nobody else has.
    const codes = roles.map((r: any) => r.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(medical.key).not.toBe((await w.setup()).roles.find((r: any) => r.label === "Medical").key);
    // The first event is as it was.
    expect((await w.setup()).roles.some((r: any) => r.label === "Volunteers")).toBe(false);
    // Doing it again changes nothing.
    const again = await api().post(`${w.base(w.next)}/badge-roles/copy`).set(bearer(w.owner.token)).send({ from: w.event._id });
    expect(again.body.roles).toHaveLength(roles.length);
  });

  it("works from an event still on the defaults, and by the event's address", async () => {
    const w = await world();
    await w.save((roles) => [...roles, MEDICAL]);
    const copied = await api().post(`${w.base(w.next)}/badge-roles/copy`).set(bearer(w.owner.token)).send({ from: w.event.slug });
    expect(copied.status).toBe(200);
    expect(copied.body.roles).toHaveLength(7);
    const fresh = await api().post(`${w.base(w.event)}/badge-roles/copy`).set(bearer(w.owner.token)).send({ from: w.next._id });
    expect(fresh.status).toBe(200);
    expect(fresh.body.roles).toHaveLength(7);
  });

  it("refuses the same event, one that is not found, and another organiser's", async () => {
    const w = await world();
    const copy = (token: string, e: any, from: unknown) => api().post(`${w.base(e)}/badge-roles/copy`).set(bearer(token)).send({ from });
    expect((await copy(w.owner.token, w.event, w.event._id)).status).toBe(400);
    expect((await copy(w.owner.token, w.event, "0123456789abcdef01234567")).status).toBe(404);
    expect((await copy(w.owner.token, w.event, undefined)).status).toBe(404);
    expect((await copy(w.owner.token, w.event, w.theirs._id)).status).toBe(403);
    expect((await copy(w.rival.token, w.theirs, w.event._id)).status).toBe(403);
    expect((await copy(w.rival.token, w.event, w.theirs._id)).status).toBe(403);
    expect(await eventModel.countDocuments({ badgeRoles: { $exists: true } })).toBe(0);
  });

  it("stops at twenty roles", async () => {
    const w = await world();
    await w.save((roles) => [...roles, ...Array.from({ length: 14 }, (_, i) => ({ label: `Team ${i}` }))]);
    await w.save((roles) => [...roles, ...Array.from({ length: 5 }, (_, i) => ({ label: `Other ${i}` }))], w.next);
    const res = await api().post(`${w.base(w.next)}/badge-roles/copy`).set(bearer(w.owner.token)).send({ from: w.event._id });
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toMatch(/up to 20/);
  });
});
