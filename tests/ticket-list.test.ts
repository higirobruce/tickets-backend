import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId } from "./helpers";
import { ticketModel } from "../models/tickets";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** 23 tickets for one event (newest last created), plus one for another event. */
async function seed() {
  const admin = await registerAndLogin("admin@example.com"); // the first account made is the admin
  const owner = await registerOrganiser("owner@example.com");
  const rival = await registerOrganiser("rival@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody());
  const { body: other } = await api().post("/events").set(bearer(rival.token)).send(eventBody());
  const rows: any[] = [];
  for (let i = 1; i <= 23; i++) {
    rows.push({
      number: i,
      code: i === 7 ? "K7QM3FXD" : `AB${String(i).padStart(2, "0")}CDEF`.replace(/[IL]/g, "J"),
      qrCode: "x",
      event: dbId(event._id),
      ticketPackage: { title: i % 2 ? "VIP" : "Regular", price: 1000 },
      payment: { provider: "mock", ref: `r${i}`, amount: 1000, currency: "BIF", phone: `2577900${String(1000 + i)}` },
      status: i <= 5 ? "consumed" : "pending",
      complimentary: i > 20,
      buyer: i === 9 ? { name: "Aline Uwase", email: "aline@example.com" } : undefined,
      createdAt: new Date(Date.now() - (24 - i) * 60000),
    });
  }
  rows.push({ number: 99, code: "ZZZZ0000", qrCode: "x", event: dbId(other._id), ticketPackage: { title: "VIP", price: 1 } });
  await ticketModel.create(rows);
  return { owner, rival, event, admin };
}

describe("the organiser's ticket list", () => {
  const list = (event: any, token: string, query = "") => api().get(`/events/${event._id}/tickets${query}`).set(bearer(token));

  it("pages newest first, ten at a time by default, and only this event's tickets", async () => {
    const { owner, event } = await seed();
    const first = await list(event, owner.token);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ total: 23, page: 1, pages: 3, size: 10 });
    expect(first.body.tickets).toHaveLength(10);
    expect(first.body.tickets[0].number).toBe(23);
    const last = await list(event, owner.token, "?page=3");
    expect(last.body.tickets.map((t: any) => t.number)).toEqual([3, 2, 1]);
    expect(first.body.tickets[0].qrCode).toBeUndefined();
  });

  it("takes only the allowed page sizes, and keeps the page inside the range", async () => {
    const { owner, event } = await seed();
    expect((await list(event, owner.token, "?size=25")).body.tickets).toHaveLength(23);
    expect((await list(event, owner.token, "?size=7")).body.size).toBe(10);
    expect((await list(event, owner.token, "?page=99")).body.page).toBe(3);
    expect((await list(event, owner.token, "?page=-4")).body.page).toBe(1);
    expect((await list(event, owner.token, "?page=abc")).body.page).toBe(1);
  });

  it("filters by status, and free tickets", async () => {
    const { owner, event } = await seed();
    expect((await list(event, owner.token, "?status=consumed")).body.total).toBe(5);
    expect((await list(event, owner.token, "?status=pending")).body.total).toBe(18);
    expect((await list(event, owner.token, "?status=free")).body.total).toBe(3);
    expect((await list(event, owner.token, "?status=anything")).body.total).toBe(23);
  });

  it("searches by code however it is typed, and by part of it", async () => {
    const { owner, event } = await seed();
    for (const typed of ["K7QM3FXD", "k7qm-3fxd", "K7QM 3FXD", "k7qm", "3fxd"]) {
      const res = await list(event, owner.token, `?q=${encodeURIComponent(typed)}`);
      expect(res.body.tickets.map((t: any) => t.number), typed).toEqual([7]);
    }
    expect((await list(event, owner.token, "?q=ZZZZ0000")).body.total).toBe(0); // another event's ticket
  });

  it("searches by phone, buyer name or email, and package", async () => {
    const { owner, event } = await seed();
    expect((await list(event, owner.token, "?q=2577900" + "1012")).body.tickets.map((t: any) => t.number)).toEqual([12]);
    expect((await list(event, owner.token, "?q=%2B257 79 001012")).body.total).toBe(1); // a number as people write it
    expect((await list(event, owner.token, "?q=uwase")).body.tickets.map((t: any) => t.number)).toEqual([9]);
    expect((await list(event, owner.token, "?q=ALINE@")).body.total).toBe(1);
    expect((await list(event, owner.token, "?q=regular")).body.total).toBe(11);
  });

  it("combines search, filter and paging, and treats odd input as plain text", async () => {
    const { owner, event } = await seed();
    const res = await list(event, owner.token, "?q=vip&status=pending&size=10&page=2");
    expect(res.body.total).toBe(9); // the odd numbers from 7 to 23 are VIP and not used
    expect(res.body.page).toBe(1); // page 2 does not exist, so the last page is shown
    expect(res.body.tickets.every((t: any) => t.status === "pending" && t.ticketPackage.title === "VIP")).toBe(true);
    for (const odd of [".*", "(", "[a-", "\\", "$^", "a".repeat(500)]) {
      expect((await list(event, owner.token, `?q=${encodeURIComponent(odd)}`)).status, odd).toBe(200);
    }
    expect((await list(event, owner.token, "?q=.*")).body.total).toBe(0);
  });

  it("is closed to other organisers and anonymous callers, open to admins", async () => {
    const { owner, rival, event, admin } = await seed();
    expect((await api().get(`/events/${event._id}/tickets`)).status).toBe(401);
    expect((await list(event, rival.token)).status).toBe(403);
    expect((await list(event, admin.token)).status).toBe(200);
    expect((await list(event, owner.token)).status).toBe(200);
  });
});

describe("paid and complimentary tickets apart", () => {
  it("the ticket list can show paid tickets alone, and free tickets alone", async () => {
    const { owner, event } = await seed();
    const paid = await api().get(`/events/${event._id}/tickets?status=paid&size=50`).set(bearer(owner.token));
    expect(paid.body.total).toBe(20); // 23 tickets, the last three are free
    expect(paid.body.tickets.every((t: any) => !t.complimentary)).toBe(true);
    expect((await api().get(`/events/${event._id}/tickets?status=free`).set(bearer(owner.token))).body.total).toBe(3);
  });

  it("the dashboard counts them apart, and they add up to every ticket", async () => {
    const { owner, event } = await seed();
    const dash = (await api().get(`/events/${event._id}/dashboard`).set(bearer(owner.token))).body;
    expect(dash.totals).toMatchObject({ tickets: 23, paid: 20, complimentary: 3 });
    const sum = (key: string) => dash.byPackage.reduce((n: number, p: any) => n + p[key], 0);
    expect(sum("paid")).toBe(20);
    expect(sum("complimentary")).toBe(3);
    expect(sum("count")).toBe(23);
    expect(dash.totals.revenue).toEqual([{ currency: "BIF", amount: 20000, tickets: 20 }]); // free tickets earn nothing
  });
});
