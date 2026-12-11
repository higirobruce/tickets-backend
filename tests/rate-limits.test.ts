import { describe, it, expect, vi } from "vitest";
import { api, registerOrganiser, seedEvent, dbId } from "./helpers";
import { ticketModel } from "../models/tickets";

// Limits are skipped under test. Turn them on before the app is imported.
vi.hoisted(() => {
  process.env.NODE_ENV = "development";
  process.env.VITEST = "";
});

/** What nginx adds. Each test uses its own address so their allowances do not mix. */
const via = (ip: string) => ({ "X-Forwarded-For": ip });
const limitOf = (res: { headers: Record<string, unknown> }) => res.headers["ratelimit-limit"];

describe("rate limits", () => {
  it("does not limit the web server reading events on the same machine", async () => {
    for (const path of ["/events", "/events/000000000000000000000000"]) {
      const res = await api().get(path);
      expect(res.status).not.toBe(429);
      expect(limitOf(res)).toBeUndefined();
    }
  });

  it("limits event reads that come through the proxy, even if they claim to be local", async () => {
    expect(limitOf(await api().get("/events").set(via("203.0.113.1")))).toBe("600");
    expect(limitOf(await api().get("/events").set(via("127.0.0.1")))).toBe("600");
  });

  it("keeps every other local request limited", async () => {
    expect(limitOf(await api().post("/events"))).toBe("600");
    expect(limitOf(await api().get("/tickets/10000001"))).toBe("600");
  });

  it("gives payment status checks their own allowance, separate from starting payments", async () => {
    const ip = via("203.0.113.2");
    for (let i = 0; i < 70; i++) {
      const res = await api().get("/payments/unknown-reference").set(ip);
      expect(res.status).not.toBe(429);
      expect(limitOf(res)).toBe("900");
    }
    for (let i = 0; i < 60; i++) {
      expect((await api().post("/payments/start").set(ip).send({})).status).not.toBe(429);
    }
    expect((await api().post("/payments/start").set(ip).send({})).status).toBe(429);
    expect((await api().get("/payments/providers").set(ip)).status).toBe(200);
  });

  it("limits uploads, but never the loading of posters", async () => {
    const ip = via("203.0.113.4");
    const loaded = await api().get("/uploads/posters/missing.jpg").set(ip);
    expect(loaded.status).toBe(404);
    for (let i = 0; i < 30; i++) {
      expect((await api().post("/uploads/posters").set(ip)).status).toBe(401);
    }
    expect((await api().post("/uploads/posters").set(ip)).status).toBe(429);
  });

  it("does not count provider callbacks against the limit for starting payments", async () => {
    const res = await api().post("/payments/momo/callback").set(via("203.0.113.3")).send({ externalId: "unknown" });
    expect(res.status).toBe(404);
    expect(limitOf(res)).toBe("900");
  });

  it("blocks an address after 20 wrong ticket codes, without counting right ones", async () => {
    const ip = via("203.0.113.5");
    await ticketModel.create({ number: 1, code: "K70M1F1D", qrCode: "x" });
    for (let i = 0; i < 30; i++) expect((await api().get("/tickets/K70M-1F1D").set(ip)).status).toBe(200);
    for (let i = 0; i < 20; i++) {
      // Every way of opening a ticket draws on the same allowance.
      const path = ["/tickets/AAAA000", "/tickets/validate/ZZZZ0000", "/tickets/show/10000001"][i % 3];
      expect((await api().get(path).set(ip)).status).toBe(404);
    }
    const blocked = await api().get("/tickets/ZZZZ0001").set(ip);
    expect(blocked.status).toBe(429);
    expect(blocked.body.errorMessage).toMatch(/wrong ticket codes/);
    expect((await api().get("/tickets/K70M-1F1D").set(via("203.0.113.6"))).status).toBe(200);
  });

  it("blocks guessing through the event page's ticket check, without counting right codes", async () => {
    const ip = via("203.0.113.10");
    const event = await seedEvent();
    await ticketModel.create({ number: 3, code: "C3333333", qrCode: "x", event: dbId(event._id) });
    const check = (code: string, from = ip) => api().post(`/events/${event._id}/check`).set(from).send({ code });
    for (let i = 0; i < 30; i++) expect((await check("C3333333")).body.result).toBe("unused");
    for (let i = 0; i < 20; i++) expect((await check("ZZZZ0000")).body.result).toBe("invalid");
    const blocked = await check("ZZZZ0001");
    expect(blocked.status).toBe(429);
    expect(blocked.body.errorMessage).toMatch(/wrong ticket codes/);
    expect((await check("C3333333", via("203.0.113.11"))).body.result).toBe("unused");
  });

  it("limits wrong codes at the gate for each account, not the whole venue", async () => {
    const one = await registerOrganiser("one@example.com");
    const two = await registerOrganiser("two@example.com");
    const event = await seedEvent({ owner: dbId(two.user._id), date: new Date(Date.now() + 60 * 60 * 1000) });
    await ticketModel.create({ number: 2, code: "M2222222", qrCode: "x", event: dbId(event._id) });
    const venue = via("203.0.113.7");
    const scan = (token: string, code: string) => api().post(`/tickets/scan/${code}`).set(venue).set({ Authorization: `Bearer ${token}` });
    for (let i = 0; i < 60; i++) expect((await scan(one.token, "ZZZZ0000")).status).toBe(404);
    expect((await scan(one.token, "ZZZZ0000")).status).toBe(429);
    expect((await scan(two.token, "M2222222")).status).toBe(200);
    for (let i = 0; i < 70; i++) expect((await scan(two.token, "M2222222")).status).toBe(409); // already used is not a guess
  });

  it("lets one address create three accounts an hour, and all addresses fifteen", async () => {
    let made = 0;
    const signUp = (ip: string, email = `new${made++}@example.com`) =>
      api().post("/users/register").set(via(ip)).send({ firstName: "A", email, password: "pw-123456" });
    const first = "198.51.100.1";
    // A form sent back with a mistake does not count.
    for (let i = 0; i < 5; i++) expect((await signUp(first, "not-an-address")).status).toBe(400);
    for (let i = 0; i < 3; i++) expect((await signUp(first)).status).toBe(201);
    const blocked = await signUp(first);
    expect(blocked.status).toBe(429);
    expect(blocked.body.errorMessage).toMatch(/Too many sign-ups/);

    // Changing address only goes so far. The two organisers signed up earlier in this file count too.
    let accepted = 0;
    for (let i = 2; i < 30; i++) if ((await signUp(`198.51.100.${i}`)).status === 201) accepted++;
    expect(accepted).toBe(15 - 3 - 2);
  });

  it("limits logging in hard, but not an organiser managing their team", async () => {
    const ip = via("203.0.113.9");
    for (let i = 0; i < 40; i++) expect((await api().get("/users/staff").set(ip)).status).toBe(401);
    for (let i = 0; i < 20; i++) expect((await api().post("/users/login").set(ip).send({})).status).toBe(401);
    expect((await api().post("/users/login").set(ip).send({})).status).toBe(429);
    expect((await api().post("/users/reset").set(ip).send({})).status).toBe(429);
  });
});
