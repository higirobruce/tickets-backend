import { describe, it, expect, vi } from "vitest";
import { api, registerOrganiser, eventBody, dbId } from "./helpers";
import { ticketModel } from "../models/tickets";
import { ticketArt } from "../services/ticketSheet";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** An event with five free tickets for BANCOBU, one paid ticket and one free ticket already used. */
async function seed() {
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody());
  await api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token)).send({ email: "guest@example.com", packageId: event.packages[0]._id, quantity: 5, note: "BANCOBU" });
  const row = (number: number, more: any) => ({ number, code: `PAID000${number}`, qrCode: "x", event: dbId(event._id), ticketPackage: { title: "VIP", price: 1000 }, ...more });
  await ticketModel.create([
    row(1, { payment: { provider: "mock", ref: "r1", amount: 1000, currency: "BIF", phone: "25779000001" } }),
    row(2, { complimentary: true, status: "consumed", note: "Press" }),
  ]);
  const list = (query = "") => api().get(`/events/${event._id}/tickets${query}`).set(bearer(owner.token));
  const printable = (query = "") => api().get(`/events/${event._id}/tickets/printable${query}`).set(bearer(owner.token));
  const print = (ids: unknown, token = owner.token) =>
    api().post(`/events/${event._id}/tickets/print`).set(bearer(token)).send({ ids }).buffer(true).parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => done(null, Buffer.concat(chunks)));
    });
  const idOf = async (number: number) => (await list()).body.tickets.find((t: any) => t.number === number)._id;
  return { owner, rival, event, list, printable, print, idOf };
}

const pages = (pdf: Buffer) => (pdf.toString("latin1").match(/\/Type \/Page\b/g) || []).length;
const message = (res: any) => JSON.parse(res.body.toString()).errorMessage;

describe("printing complimentary tickets", () => {
  it("counts what may be printed, and shows and finds the name on a free ticket", async () => {
    const { list } = await seed();
    const all = await list();
    expect(all.body.printable).toEqual({ matching: 5, total: 5 });
    expect(all.body.tickets.filter((t: any) => t.note === "BANCOBU")).toHaveLength(5);
    expect((await list("?q=bancobu")).body.total).toBe(5);
    expect((await list("?status=paid")).body.printable).toEqual({ matching: 0, total: 5 });
    expect((await list("?status=consumed")).body.printable).toEqual({ matching: 0, total: 5 });
  });

  it("gives the ids of every printable ticket the search leaves", async () => {
    const { printable } = await seed();
    expect((await printable()).body.ids).toHaveLength(5);
    expect((await printable("?q=press")).body.ids).toHaveLength(0);
    expect((await printable("?q=bancobu")).body.ids).toHaveLength(5);
  });

  it("makes a PDF with four tickets to a page", async () => {
    const { printable, print } = await seed();
    const { ids } = (await printable()).body;
    const four = await print(ids.slice(0, 4));
    expect(four.status).toBe(200);
    expect(four.headers["content-type"]).toContain("application/pdf");
    expect(pages(four.body)).toBe(1);
    expect(pages((await print(ids)).body)).toBe(2);
  });

  it("prints no paid ticket, no used one, and nothing when one of those is among the chosen", async () => {
    const { printable, print, idOf } = await seed();
    const { ids } = (await printable()).body;
    for (const refused of [await idOf(1), await idOf(2)]) {
      const res = await print([ids[0], refused]);
      expect(res.status).toBe(400);
      expect(message(res)).toContain("1 of those chosen is not");
    }
    expect((await print([])).status).toBe(400);
    expect((await print(["nonsense"])).status).toBe(400);
  });

  it("is for those who run the event", async () => {
    const { printable, print, rival, event } = await seed();
    const { ids } = (await printable()).body;
    expect((await print(ids, rival.token)).status).toBe(403);
    expect((await api().get(`/events/${event._id}/tickets/printable`).set(bearer(rival.token))).status).toBe(403);
    expect((await api().post(`/events/${event._id}/tickets/print`).send({ ids })).status).toBe(401);
  });

  it("sets the part of a title after a dash under the rest", () => {
    const art = ticketArt({ title: "Miss Burundi 2026 - GRANDE FINALE", date: "2026-12-12T16:00:00Z", location: "Roof Top" }, { code: "SSY0QQXA", note: "ECONET", ticketPackage: { title: "VIP" } });
    expect(art).toMatchObject({ title: "Miss Burundi 2026", subtitle: "GRANDE FINALE", when: "Sat 12 Dec 2026, 18:00", name: "ECONET", code: "SSY0-QQXA" });
    expect(art.link).toMatch(/\/tickets\/validate\/SSY0QQXA$/);
  });
});
