import fs from "fs";
import path from "path";
import sharp from "sharp";
import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, seedDesk } from "./helpers";
import { badgeModel, badgeScanModel } from "../models/badges";
import { eventModel } from "../models/events";
import { parseCsv } from "../services/badgeImport";
import { prefixFor, staffIdFrom, tokenFrom, cleanZones } from "../services/badges";
import { privateDir, purgeOldBadgePhotos } from "../services/badgePhotos";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";

/** An admin, an organiser with an event, a rival, and gate accounts: one on the event, one not. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com");
  const make = async (token: string, title: string) => (await api().post("/events").set(bearer(token)).send(eventBody({ title }))).body;
  const event = await make(owner.token, "Buja Fest 2025");
  const other = await make(owner.token, "Second Night");
  const addStaff = async (email: string, events: string[], role?: string) => {
    const res = await api().post("/users/staff").set(bearer(admin.token)).send({ firstName: "Gate", email, password: PASSWORD, events, ...(role ? { role } : {}), ...(role === "agent" ? await seedDesk() : {}) });
    expect(res.status).toBe(201);
    return (await api().post("/users/login").send({ username: email, password: PASSWORD })).body.token as string;
  };
  const gate = await addStaff("gate@example.com", [event._id]);
  const strayGate = await addStaff("stray@example.com", [other._id]);
  const agent = await addStaff("agent@example.com", [event._id], "agent");
  const base = `/events/${event._id}`;
  const add = async (fullName: string, role = "security", extra: any = {}) =>
    (await api().post(`${base}/badges`).set(bearer(owner.token)).send({ fullName, role, ...extra })).body;
  const tokenOf = async (badge: any) => (await badgeModel.findById(dbId(badge._id)))!.token;
  const photo = () => sharp({ create: { width: 300, height: 400, channels: 3, background: "#336699" } }).png().toBuffer();
  return { admin, owner, rival, event, other, gate, strayGate, agent, base, add, tokenOf, photo };
}

describe("roles, zones and staff IDs", () => {
  it("offers the six roles with their colours and default zones", async () => {
    const w = await world();
    const res = await api().get(`${w.base}/badge-setup`).set(bearer(w.owner.token));
    expect(res.status).toBe(200);
    expect(res.body.roles.map((r: any) => r.key)).toEqual(["security", "media", "protocol", "promoters", "agents", "gate"]);
    expect(res.body.roles[0]).toMatchObject({ label: "Security", code: "SEC", color: "#C62828", zones: ["All areas"] });
    expect(res.body.prefix).toBe("BF25");
    expect(res.body.counts.security).toEqual({ active: 0, revoked: 0 });
  });

  it("lets the organiser change a role's zones, tidied, for this event only", async () => {
    const w = await world();
    const put = await api().put(`${w.base}/badge-zones`).set(bearer(w.owner.token)).send({ zones: { media: ["  Stage front ", "Press area", "press AREA", "", "Mixing desk"] } });
    expect(put.status).toBe(200);
    expect(put.body.roles.find((r: any) => r.key === "media").zones).toEqual(["Stage front", "Press area", "Mixing desk"]);
    const other = await api().get(`/events/${w.other._id}/badge-setup`).set(bearer(w.owner.token));
    expect(other.body.roles.find((r: any) => r.key === "media").zones).toEqual(["Stage front", "Press area"]);
    expect((await api().put(`${w.base}/badge-zones`).set(bearer(w.owner.token)).send({ zones: { pilot: ["x"] } })).status).toBe(400);
    expect((await api().put(`${w.base}/badge-zones`).set(bearer(w.owner.token)).send({ zones: { media: "x" } })).status).toBe(400);
    expect((await api().put(`${w.base}/badge-zones`).set(bearer(w.owner.token)).send({})).status).toBe(400);
  });

  it("gives each badge an ID from the event's initials, the role's code and a number that counts per role", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    const b = await w.add("Eric Ndayisenga");
    const m = await w.add("Pascal Irakoze", "media");
    expect(a.staffId).toBe("BF25-SEC-0001");
    expect(b.staffId).toBe("BF25-SEC-0002");
    expect(m.staffId).toBe("BF25-MED-0001");
    expect((await w.add("Someone", "gate")).staffId).toBe("BF25-GSC-0001");
    expect(a).toMatchObject({ roleLabel: "Security", organisation: "In-house", zones: ["All areas"], status: "active", hasPhoto: false });
    expect(a.token).toBeUndefined(); // the code is not sent to the organiser's screen
  });

  it("starts the IDs from the name and the year", () => {
    expect(prefixFor({ title: "Buja Fest 2025", date: "2026-12-02" })).toBe("BF25");
    expect(prefixFor({ title: "Lake Sounds Festival", date: "2027-04-02T10:00:00Z" })).toBe("LSF27");
    expect(prefixFor({ title: "Soirée Électro", date: "2026-05-01T10:00:00Z" })).toBe("SE26");
    expect(prefixFor({ title: "2025", date: "2026-05-01T10:00:00Z" })).toBe("EV25");
  });

  it("refuses a missing name, an unknown role, and badly formed zones", async () => {
    const w = await world();
    const post = (body: any) => api().post(`${w.base}/badges`).set(bearer(w.owner.token)).send(body);
    expect((await post({ fullName: "  ", role: "security" })).status).toBe(400);
    expect((await post({ fullName: "A", role: "pilot" })).status).toBe(400);
    expect((await post({ fullName: "A", role: "security", zones: "all" })).status).toBe(400);
    const own = await post({ fullName: "Zed", role: "media", zones: ["Roof"] });
    expect(own.body).toMatchObject({ zones: ["Roof"], ownZones: true });
  });

  it("reads zones, codes and IDs as people type them", () => {
    expect(cleanZones(["a", "A", " b "])).toEqual(["a", "b"]);
    expect(cleanZones("x")).toBeNull();
    expect(cleanZones(Array.from({ length: 20 }, (_, i) => `z${i}`))).toHaveLength(8);
    expect(tokenFrom("k7qm 3fxd 9abc")).toBe("K7QM3FXD9ABC");
    expect(tokenFrom("https://tikeventz.com/b/K7QM3FXD9ABC")).toBe("K7QM3FXD9ABC");
    expect(tokenFrom("tikeventz.com/b/k7qm3fxd9abc?x=1")).toBe("K7QM3FXD9ABC");
    expect(tokenFrom("K7QM3FXD")).toBeNull(); // a ticket's code is shorter
    expect(staffIdFrom("bf25 sec 0042")).toBe("BF25-SEC-0042");
    expect(staffIdFrom("K7QM3FXD")).toBeNull();
  });
});

describe("typing a staff ID at the gate", () => {
  it("finds the badge even when the ID is as long as a QR code", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    // An event with three words in its name gives IDs like SMF26-SEC-0001: twelve characters without dashes.
    await badgeModel.updateOne({ _id: dbId(a._id) }, { $set: { staffId: "SMF26-SEC-0001" } });
    for (const code of ["SMF26-SEC-0001", "smf26 sec 0001"]) {
      const res = await api().post(`/badges/scan?event=${w.event._id}`).set(bearer(w.owner.token)).send({ code });
      expect(res.status).toBe(200);
      expect(res.body.badge.fullName).toBe("Aline Uwase");
    }
  });
});

describe("managing badges", () => {
  it("is for the event's organiser and admins only", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const paths = [["get", `${w.base}/badges`], ["get", `${w.base}/badge-setup`], ["post", `${w.base}/badges`], ["put", `${w.base}/badges/${a._id}`], ["post", `${w.base}/badges/pdf`], ["post", `${w.base}/badges/import`], ["get", `${w.base}/badges/scans`], ["post", `${w.base}/badges/${a._id}/revoke`]] as const;
    for (const [method, url] of paths) {
      expect((await (api() as any)[method](url)).status, `${method} ${url} anonymous`).toBe(401);
      for (const [who, token] of [["rival", w.rival.token], ["gate", w.gate], ["agent", w.agent]] as const) {
        expect((await (api() as any)[method](url).set(bearer(token)).send({})).status, `${method} ${url} ${who}`).toBe(403);
      }
    }
    expect((await api().get(`${w.base}/badges`).set(bearer(w.admin.token))).status).toBe(200);
  });

  it("lists newest first, ten at a time, and searches and filters", async () => {
    const w = await world();
    for (let i = 1; i <= 12; i++) await w.add(`Person ${String(i).padStart(2, "0")}`, i % 3 ? "security" : "media", i === 5 ? { organisation: "Radio Isanganiro" } : {});
    const list = (q = "") => api().get(`${w.base}/badges${q}`).set(bearer(w.owner.token));
    const first = await list();
    expect(first.body).toMatchObject({ total: 12, pages: 2, page: 1, size: 10 });
    expect(first.body.badges[0].fullName).toBe("Person 12");
    expect((await list("?page=2")).body.badges).toHaveLength(2);
    expect((await list("?q=person 07")).body.badges.map((b: any) => b.fullName)).toEqual(["Person 07"]);
    expect((await list("?q=isanganiro")).body.badges.map((b: any) => b.fullName)).toEqual(["Person 05"]);
    expect((await list("?q=BF25-MED")).body.total).toBe(4);
    expect((await list("?role=media")).body.total).toBe(4);
    expect((await list("?role=pilot")).body.total).toBe(12); // an unknown role is ignored
    expect((await list("?q=.*")).body.total).toBe(0);
    expect((await list()).body.badges.every((b: any) => b.token === undefined)).toBe(true);
  });

  it("changes a person's details; a new role makes a new badge and the old QR dies", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    const oldToken = await w.tokenOf(a);
    const same = await api().put(`${w.base}/badges/${a._id}`).set(bearer(w.owner.token)).send({ fullName: "  Aline  Uwase-Nzeyimana ", organisation: "Radio Isanganiro", zones: ["Roof"] });
    expect(same.body).toMatchObject({ fullName: "Aline Uwase-Nzeyimana", organisation: "Radio Isanganiro", zones: ["Roof"], staffId: a.staffId, replaced: false });
    expect(await w.tokenOf(a)).toBe(oldToken);
    const reset = await api().put(`${w.base}/badges/${a._id}`).set(bearer(w.owner.token)).send({ zones: null });
    expect(reset.body).toMatchObject({ zones: ["All areas"], ownZones: false });
    const moved = await api().put(`${w.base}/badges/${a._id}`).set(bearer(w.owner.token)).send({ role: "media" });
    expect(moved.body).toMatchObject({ role: "media", staffId: "BF25-MED-0001", replaced: true });
    expect(await w.tokenOf(a)).not.toBe(oldToken);
    expect((await api().get(`/badges/check/${oldToken}`)).status).toBe(404);
    expect((await api().put(`${w.base}/badges/${a._id}`).set(bearer(w.owner.token)).send({ fullName: " " })).status).toBe(400);
    expect((await api().put(`${w.base}/badges/${a._id}`).set(bearer(w.owner.token)).send({ role: "pilot" })).status).toBe(400);
  });

  it("works only on this event's badges", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const elsewhere = `/events/${w.other._id}/badges/${a._id}`;
    expect((await api().put(elsewhere).set(bearer(w.owner.token)).send({ fullName: "X" })).status).toBe(404);
    expect((await api().post(`${elsewhere}/revoke`).set(bearer(w.owner.token))).status).toBe(404);
    expect((await api().delete(elsewhere).set(bearer(w.owner.token))).status).toBe(404);
  });

  it("revokes a badge and takes it back", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const token = await w.tokenOf(a);
    const revoked = await api().post(`${w.base}/badges/${a._id}/revoke`).set(bearer(w.owner.token)).send({ reason: "  Lost on the way  " });
    expect(revoked.body).toMatchObject({ status: "revoked", revokeReason: "Lost on the way" });
    expect((await api().get(`/badges/check/${token}`)).body).toMatchObject({ valid: false, status: "revoked" });
    const again = await api().post(`${w.base}/badges/${a._id}/revoke`).set(bearer(w.owner.token)).send({ reason: "Other" });
    expect(again.body.revokeReason).toBe("Lost on the way"); // the first reason and time stand
    const back = await api().post(`${w.base}/badges/${a._id}/restore`).set(bearer(w.owner.token));
    expect(back.body).toMatchObject({ status: "active" });
    expect(back.body.revokeReason).toBeUndefined();
    expect((await api().get(`/badges/check/${token}`)).body.valid).toBe(true);
  });

  it("reissues a lost badge: the same person and ID, a new QR, the old one dead", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const old = await w.tokenOf(a);
    await api().post(`${w.base}/badges/${a._id}/revoke`).set(bearer(w.owner.token)).send({});
    const fresh = await api().post(`${w.base}/badges/${a._id}/reissue`).set(bearer(w.owner.token));
    expect(fresh.body).toMatchObject({ status: "active", staffId: a.staffId, fullName: "Aline" });
    expect(fresh.body.reissuedAt).toBeTruthy();
    const next = await w.tokenOf(a);
    expect(next).not.toBe(old);
    expect((await api().get(`/badges/check/${old}`)).status).toBe(404);
    expect((await api().get(`/badges/check/${next}`)).body.valid).toBe(true);
  });

  it("deletes a badge nobody scanned, and keeps one that was scanned", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const b = await w.add("Eric");
    await api().post(`/badges/scan?event=${w.event._id}`).set(bearer(w.gate)).send({ code: await w.tokenOf(b) });
    expect((await api().delete(`${w.base}/badges/${a._id}`).set(bearer(w.owner.token))).body).toEqual({ deleted: true });
    expect((await api().delete(`${w.base}/badges/${b._id}`).set(bearer(w.owner.token))).status).toBe(409);
    expect(await badgeModel.countDocuments()).toBe(1);
  });
});

describe("staff photos", () => {
  it("are cropped square, kept in a private folder, and shown only to those who work on the event", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const up = await api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token)).attach("photo", await w.photo(), "me.png");
    expect(up.status).toBe(201);
    expect(up.body.hasPhoto).toBe(true);
    const stored = (await badgeModel.findById(dbId(a._id)))!.photo!;
    const file = path.join(privateDir(), "badge-photos", stored);
    expect(fs.existsSync(file)).toBe(true);
    const meta = await sharp(file).metadata();
    expect([meta.width, meta.height, meta.format]).toEqual([500, 500, "jpeg"]);
    // never served as a public upload
    expect((await api().get(`/uploads/badge-photos/${stored}`)).status).toBe(404);
    expect((await api().get(`/uploads/${stored}`)).status).toBe(404);
    const photo = (token?: string) => token ? api().get(`/badges/${a._id}/photo`).set(bearer(token)) : api().get(`/badges/${a._id}/photo`);
    expect((await photo()).status).toBe(401);
    expect((await photo(w.owner.token)).status).toBe(200);
    expect((await photo(w.owner.token)).headers["content-type"]).toBe("image/jpeg");
    expect((await photo(w.gate)).status).toBe(200);
    expect((await photo(w.admin.token)).status).toBe(200);
    expect((await photo(w.rival.token)).status).toBe(403);
    expect((await photo(w.strayGate)).status).toBe(403);
    expect((await photo(w.agent)).status).toBe(403);
  });

  it("replacing one removes the old file, and removing one removes the file", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const send = async () => api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token)).attach("photo", await w.photo(), "me.png");
    await send();
    const first = (await badgeModel.findById(dbId(a._id)))!.photo!;
    await send();
    const second = (await badgeModel.findById(dbId(a._id)))!.photo!;
    expect(second).not.toBe(first);
    expect(fs.existsSync(path.join(privateDir(), "badge-photos", first))).toBe(false);
    const gone = await api().delete(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token));
    expect(gone.body.hasPhoto).toBe(false);
    expect(fs.existsSync(path.join(privateDir(), "badge-photos", second))).toBe(false);
    expect((await api().get(`/badges/${a._id}/photo`).set(bearer(w.owner.token))).status).toBe(404);
  });

  it("refuse what is not a picture, and what is too big", async () => {
    const w = await world();
    const a = await w.add("Aline");
    const post = (buf: Buffer, name: string) => api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token)).attach("photo", buf, name);
    expect((await post(Buffer.from("not a picture"), "x.png")).status).toBe(400);
    expect((await post(Buffer.alloc(9 * 1024 * 1024, 1), "big.png")).status).toBe(413);
    expect((await api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token))).status).toBe(400);
  });

  it("are deleted a month after the event ended, and the badge stays", async () => {
    const w = await world();
    const a = await w.add("Aline");
    await api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token)).attach("photo", await w.photo(), "me.png");
    const stored = (await badgeModel.findById(dbId(a._id)))!.photo!;
    expect(await purgeOldBadgePhotos(30)).toBe(0); // the event is still ahead
    const long = new Date(Date.now() - 40 * 864e5);
    await eventModel.updateOne({ _id: dbId(w.event._id) }, { $set: { date: long, endDate: new Date(long.getTime() + 4 * 36e5) } });
    expect(await purgeOldBadgePhotos(60)).toBe(0); // not yet 60 days
    expect(await purgeOldBadgePhotos(30)).toBe(1);
    expect(fs.existsSync(path.join(privateDir(), "badge-photos", stored))).toBe(false);
    const list = await api().get(`${w.base}/badges`).set(bearer(w.owner.token));
    expect(list.body.badges[0]).toMatchObject({ fullName: "Aline", hasPhoto: false });
  });
});

describe("importing a CSV of staff", () => {
  const post = (w: any, csv: string, dryRun = false) => api().post(`${w.base}/badges/import`).set(bearer(w.owner.token)).send({ csv, dryRun });

  it("reads quotes, semicolons, tabs and a BOM", () => {
    expect(parseCsv('﻿name,role\n"Uwase, Aline",Security\r\n"He said ""hi""",Media\n').rows).toEqual([["name", "role"], ["Uwase, Aline", "Security"], ['He said "hi"', "Media"]]);
    expect(parseCsv("nom;rôle\nAline;Sécurité\n").delimiter).toBe(";");
    expect(parseCsv("name\trole\nA\tB").delimiter).toBe("\t");
    expect(parseCsv("name,role\n\n\nA,B\n").rows).toHaveLength(2);
  });

  it("shows what each row would do without changing anything", async () => {
    const w = await world();
    await w.add("Aline Uwase", "security");
    const csv = "﻿Nom complet;Rôle;Organisation\nEric Ndayisenga;Sécurité;\nPascal Irakoze;media;Radio Isanganiro\nMarie Claire;Gate scanners;In-house\nZed;Pilot;X\n;Security;\nAline Uwase;Security;\nEric Ndayisenga;security;-\nJean;Promoteurs;Kiriri Garden";
    const res = await post(w, csv, true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ delimiter: ";", valid: 4, errors: 4, max: 500 });
    const byLine = (n: number) => res.body.rows.find((r: any) => r.line === n);
    expect(byLine(2)).toMatchObject({ fullName: "Eric Ndayisenga", role: "security", roleLabel: "Security", organisation: "In-house" });
    expect(byLine(3)).toMatchObject({ role: "media", organisation: "Radio Isanganiro" });
    expect(byLine(4)).toMatchObject({ role: "gate" });
    expect(byLine(5).error).toMatch(/"Pilot" is not a role/);
    expect(byLine(6).error).toMatch(/name is empty/);
    expect(byLine(7).error).toMatch(/already has a badge/);
    expect(byLine(8).error).toBe("Same as line 2");
    expect(byLine(9)).toMatchObject({ role: "promoters" });
    expect(await badgeModel.countDocuments()).toBe(1); // nothing was made
  });

  it("makes the badges for the rows that are fine and says how many it skipped", async () => {
    const w = await world();
    const res = await post(w, "full name,role,organisation\nAline Uwase,Security,\nEric,Media,Radio\nBad,Chef,\n");
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ created: 2, skipped: 1 });
    const list = (await api().get(`${w.base}/badges`).set(bearer(w.owner.token))).body.badges;
    expect(list.map((b: any) => b.staffId).sort()).toEqual(["BF25-MED-0001", "BF25-SEC-0001"]);
    expect(list.find((b: any) => b.fullName === "Aline Uwase").organisation).toBe("In-house");
    // importing the same file again adds nobody
    const again = await post(w, "full name,role,organisation\nAline Uwase,Security,\n");
    expect(again.status).toBe(400);
  });

  it("explains a file it cannot use", async () => {
    const w = await world();
    expect((await post(w, "")).body.errorMessage).toMatch(/first row/);
    expect((await post(w, "a,b\n1,2")).body.errorMessage).toMatch(/must name the columns/);
    expect((await post(w, "name,role\n")).body.errorMessage).toMatch(/first row/);
    const big = "name,role\n" + Array.from({ length: 501 }, (_, i) => `P${i},security`).join("\n");
    expect((await post(w, big)).body.errorMessage).toMatch(/up to 500/);
    expect((await api().post(`${w.base}/badges/import`).set(bearer(w.owner.token)).send({})).status).toBe(400);
  });
});

describe("checking a badge from a phone", () => {
  it("tells anyone whether it is valid, with the name and role and nothing more", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase", "media", { organisation: "Radio Isanganiro" });
    await api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token)).attach("photo", await w.photo(), "me.png");
    const res = await api().get(`/badges/check/${await w.tokenOf(a)}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, fullName: "Aline Uwase", roleLabel: "Media", event: { title: "Buja Fest 2025" } });
    const text = JSON.stringify(res.body);
    for (const secret of [a.staffId, "Radio", "Press area", "photo", a._id]) expect(text).not.toContain(secret);
    expect((await api().get("/badges/check/ZZZZZZZZZZZZ")).status).toBe(404);
    expect((await api().get("/badges/check/short")).status).toBe(404);
  });
});

describe("scanning badges at the gate", () => {
  const scan = (w: any, token: string, code: string, event = w.event) => api().post(`/badges/scan?event=${event._id}`).set(bearer(token)).send({ code });

  it("admits a valid badge, with who it is and what it opens, and logs it apart from tickets", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase", "protocol");
    await api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token)).attach("photo", await w.photo(), "me.png");
    const code = `https://tikeventz.com/b/${await w.tokenOf(a)}`;
    const res = await scan(w, w.gate, code);
    expect(res.status).toBe(200);
    expect(res.body.badge).toMatchObject({ fullName: "Aline Uwase", roleLabel: "Protocol", zones: ["VIP", "Backstage"], staffId: "BF25-PRO-0001", hasPhoto: true, color: "#AD1457" });
    expect(res.body.event.title).toBe("Buja Fest 2025");
    // a badge is not used up
    expect((await scan(w, w.gate, await w.tokenOf(a))).status).toBe(200);
    expect((await badgeScanModel.find()).map((s) => s.result)).toEqual(["valid", "valid"]);
    expect(await badgeModel.countDocuments({ status: "active" })).toBe(1);
  });

  it("finds a badge by its staff ID for the event the gate is set to", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    expect((await scan(w, w.gate, "bf25-sec-0001")).body.badge.fullName).toBe("Aline Uwase");
    expect((await scan(w, w.gate, "BF25-SEC-0099")).status).toBe(404);
    expect((await api().post("/badges/scan").set(bearer(w.owner.token)).send({ code: a.staffId })).status).toBe(400); // no event chosen
    expect((await scan(w, w.gate, "K7QM3FXD")).status).toBe(400); // a ticket's code
    expect((await scan(w, w.gate, "hello")).status).toBe(400);
  });

  it("refuses a revoked badge and says who and why, and logs it", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    const token = await w.tokenOf(a);
    await api().post(`${w.base}/badges/${a._id}/revoke`).set(bearer(w.owner.token)).send({ reason: "Lost" });
    const res = await scan(w, w.gate, token);
    expect(res.status).toBe(409);
    expect(res.body.errorMessage).toMatch(/^Badge revoked on .+: Lost$/);
    expect(res.body.badge.fullName).toBe("Aline Uwase");
    expect((await badgeScanModel.findOne())!.result).toBe("revoked");
  });

  it("refuses a badge of another event, naming both, and logs it", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    const res = await scan(w, w.owner.token, await w.tokenOf(a), w.other);
    expect(res.status).toBe(403);
    expect(res.body.errorMessage).toBe("This badge is for Buja Fest 2025, not Second Night");
    expect((await badgeScanModel.findOne())!.result).toBe("wrong-event");
  });

  it("is for gate staff, organisers and admins, on their own events", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    const token = await w.tokenOf(a);
    expect((await api().post("/badges/scan").send({ code: token })).status).toBe(401);
    expect((await scan(w, w.agent, token)).status).toBe(403);
    expect((await scan(w, w.rival.token, token)).status).toBe(403);
    expect((await scan(w, w.strayGate, token)).status).toBe(403); // not assigned to this event
    expect((await api().post("/badges/scan").set(bearer(w.strayGate)).send({ code: token })).status).toBe(403); // no event named, still not theirs
    expect((await scan(w, w.admin.token, token)).status).toBe(200);
    expect((await scan(w, w.owner.token, token)).status).toBe(200);
    expect((await scan(w, w.gate, "ZZZZZZZZZZZZ")).status).toBe(404);
  });

  it("lists the scans for the organiser, newest first, with who scanned", async () => {
    const w = await world();
    const a = await w.add("Aline Uwase");
    const token = await w.tokenOf(a);
    await scan(w, w.gate, token);
    await api().post(`${w.base}/badges/${a._id}/revoke`).set(bearer(w.owner.token)).send({});
    await scan(w, w.gate, token);
    const res = await api().get(`${w.base}/badges/scans`).set(bearer(w.owner.token));
    expect(res.body.total).toBe(2);
    expect(res.body.scans.map((s: any) => s.result)).toEqual(["revoked", "valid"]);
    expect(res.body.scans[0]).toMatchObject({ name: "Aline Uwase", staffId: "BF25-SEC-0001", roleLabel: "Security", by: "Gate" });
    const list = await api().get(`${w.base}/badges`).set(bearer(w.owner.token));
    expect(list.body.badges[0]).toMatchObject({ scans: 2 });
    expect(list.body.badges[0].lastScan).toBeTruthy();
  });
});

describe("printing badges", () => {
  const pdf = (w: any, body: any = {}, token = w.owner.token) => api().post(`${w.base}/badges/pdf`).set(bearer(token)).send(body).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });
  const pages = (buf: Buffer) => (buf.toString("latin1").match(/\/Type \/Page(?!s)/g) || []).length;

  it("makes one card to a page with a bleed, or nine to an A4 sheet", async () => {
    const w = await world();
    for (let i = 1; i <= 11; i++) await w.add(`Person ${i}`, "security");
    const single = await pdf(w, { layout: "single" });
    expect(single.status).toBe(200);
    expect(single.headers["content-type"]).toBe("application/pdf");
    expect(single.headers["content-disposition"]).toMatch(/attachment; filename=".+-badges-single\.pdf"/);
    expect(single.body.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pages(single.body)).toBe(11);
    expect(single.body.toString("latin1")).toMatch(/\/TrimBox \[/);
    const sheet = await pdf(w, { layout: "sheet" });
    expect(pages(sheet.body)).toBe(2); // 11 cards, nine to a page
  });

  it("prints what was chosen: some people, a role, a search, and leaves revoked badges out", async () => {
    const w = await world();
    const a = await w.add("Aline", "security");
    const b = await w.add("Eric", "media");
    const c = await w.add("Pascal", "media");
    await api().post(`${w.base}/badges/${c._id}/revoke`).set(bearer(w.owner.token)).send({});
    expect(pages((await pdf(w)).body)).toBe(2); // the revoked one is not printed
    expect(pages((await pdf(w, { includeRevoked: true })).body)).toBe(3);
    expect(pages((await pdf(w, { ids: [a._id] })).body)).toBe(1);
    expect(pages((await pdf(w, { role: "media" })).body)).toBe(1);
    expect(pages((await pdf(w, { q: "eric" })).body)).toBe(1);
    expect((await pdf(w, { q: "nobody" })).status).toBe(400);
    expect((await pdf(w, { ids: ["not-an-id"] })).status).toBe(400);
  });

  it("holds up with photos, long names, accents and no organisation", async () => {
    const w = await world();
    const a = await w.add("Jean-Baptiste Nshimirimana Hakizimana-Ndayishimiye de la Croix", "protocol", { organisation: "Association des Journalistes Indépendants du Burundi et de la région" });
    await api().post(`${w.base}/badges/${a._id}/photo`).set(bearer(w.owner.token)).attach("photo", await w.photo(), "me.png");
    await w.add("Éloïse Çelik", "gate", { zones: Array.from({ length: 8 }, (_, i) => `Zone number ${i + 1}`) });
    const res = await pdf(w, { layout: "sheet" });
    expect(res.status).toBe(200);
    expect(pages(res.body)).toBe(1);
    expect(res.body.length).toBeGreaterThan(5000);
  });

  it("is for the event's organiser and admins", async () => {
    const w = await world();
    await w.add("Aline");
    expect((await pdf(w, {}, w.rival.token)).status).toBe(403);
    expect((await pdf(w, {}, w.gate)).status).toBe(403);
    expect((await pdf(w, {}, w.admin.token)).status).toBe(200);
  });
});
