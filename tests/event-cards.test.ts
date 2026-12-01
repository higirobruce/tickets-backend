import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId } from "./helpers";
import { ticketModel } from "../models/tickets";
import { eventModel } from "../models/events";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

describe("the organiser's event cards: places and scanned, per package", () => {
  async function world() {
    const admin = await registerAndLogin("admin@example.com");
    const owner = await registerOrganiser("owner@example.com");
    const rival = await registerOrganiser("rival@example.com");
    const make = async (token: string, title: string) => (await api().post("/events").set(bearer(token)).send(eventBody({
      title,
      packages: [{ title: "Platinum", price: 20000, currency: "BIF", capacity: 120 }, { title: "Silver", price: 5000, currency: "BIF" }],
    }))).body;
    const mine = await make(owner.token, "Buja Fest");
    const theirs = await make(rival.token, "Other Fest");
    const doc: any = await eventModel.findById(dbId(mine._id));
    const [platinum, silver] = doc.packages.map((p: any) => p.toObject());
    const other: any = await eventModel.findById(dbId(theirs._id));
    let number = 1;
    const ticket = (event: any, pkg: any, status = "pending", over: any = {}) =>
      ({ number: number++, qrCode: "x", event: event._id, ticketPackage: pkg, status, ...over });
    await ticketModel.create([
      ticket(doc, platinum, "consumed"), ticket(doc, platinum, "consumed"), ticket(doc, platinum), ticket(doc, silver, "consumed"),
      ticket(other, other.packages[0].toObject(), "consumed"),
    ]);
    const mineList = async (token: string) => (await api().get("/events/mine").set(bearer(token))).body as any[];
    return { admin, owner, rival, mineList };
  }

  it("says how many places a package has and how many were scanned", async () => {
    const w = await world();
    const [event] = await w.mineList(w.owner.token);
    const platinum = event.packages.find((p: any) => p.title === "Platinum");
    const silver = event.packages.find((p: any) => p.title === "Silver");
    expect(platinum).toMatchObject({ capacity: 120, scanned: 2 });
    expect(silver.capacity).toBeUndefined(); // no limit
    expect(silver.scanned).toBe(1);
  });

  it("counts only the organiser's own events, and admins see every event", async () => {
    const w = await world();
    expect(await w.mineList(w.owner.token)).toHaveLength(1);
    const all = await w.mineList(w.admin.token);
    expect(all).toHaveLength(2);
    const other = all.find((e) => e.title === "Other Fest");
    expect(other.packages[0].scanned).toBe(1);
    expect(all.find((e) => e.title === "Buja Fest").packages[0].scanned).toBe(2);
  });

  it("is zero before anything is scanned, and the public list does not carry it", async () => {
    const owner = await registerOrganiser("owner@example.com");
    await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: [{ title: "Regular", price: 1000, currency: "BIF", capacity: 10 }] }));
    const [event] = (await api().get("/events/mine").set(bearer(owner.token))).body;
    expect(event.packages[0].scanned).toBe(0);
    const pub = (await api().get("/events")).body;
    expect(pub[0].packages[0].scanned).toBeUndefined();
  });
});
