import { describe, it, expect, vi } from "vitest";
import { api } from "./helpers";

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
    expect(limitOf(await api().get("/tickets/byNumber/1"))).toBe("600");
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
});
