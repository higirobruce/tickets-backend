import { describe, expect, it } from "vitest";
import { eventModel } from "../models/events";
import { fillMissingSlugs, slugify } from "../services/slugs";
import { publicId } from "../services/publicIds";
import { api, eventBody, registerOrganiser, seedEvent } from "./helpers";

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function create(token: string, overrides: any = {}) {
  const res = await api().post("/events").set(bearer(token)).send(eventBody(overrides));
  expect(res.status).toBe(201);
  return res.body;
}

describe("event slugs", () => {
  it("turns a title into a readable address", () => {
    expect(slugify("Buja Fest 2025")).toBe("buja-fest-2025");
    expect(slugify("  L'Été à Bujumbura: Concert & Danse! ")).toBe("l-ete-a-bujumbura-concert-danse");
    expect(slugify("🎉🎉")).toBe("event");
    expect(slugify(`${"a".repeat(79)} b`)).toBe("a".repeat(79));
  });

  it("gives every new event its own slug and ignores one sent by the client", async () => {
    const { token } = await registerOrganiser();
    const first = await create(token, { title: "Buja Fest", slug: "chosen-by-me" });
    const second = await create(token, { title: "Buja Fest" });
    const third = await create(token, { title: "Buja Fest" });
    expect([first.slug, second.slug, third.slug]).toEqual(["buja-fest", "buja-fest-2", "buja-fest-3"]);
  });

  it("copes with equal titles saved at the same moment", async () => {
    const { token } = await registerOrganiser();
    const events = await Promise.all([1, 2, 3].map(() => create(token, { title: "Same Time" })));
    expect(events.map((e) => e.slug).sort()).toEqual(["same-time", "same-time-2", "same-time-3"]);
  });

  it("never takes an address the API uses or one that looks like an id", async () => {
    expect((await seedEvent({ title: "Mine" })).slug).toBe("mine-2");
    expect((await seedEvent({ title: "5f0000000000000000000001" })).slug).toBe("5f0000000000000000000001-2");
  });

  it("finds a public event by slug or by id", async () => {
    const event = await seedEvent({ title: "Lake Night" });
    for (const key of ["lake-night", "Lake-Night", String(event._id)]) {
      const res = await api().get(`/events/${key}`);
      expect(res.status).toBe(200);
      expect(res.body._id).toBe(publicId(event._id));
    }
    expect((await api().get("/events/no-such-event")).status).toBe(404);
  });

  it("keeps drafts hidden by slug too", async () => {
    await seedEvent({ title: "Secret Show", published: false });
    expect((await api().get("/events/secret-show")).status).toBe(404);
  });

  it("keeps the slug when the title changes", async () => {
    const { token } = await registerOrganiser();
    await create(token, { title: "First Name" });
    const res = await api().put("/events/first-name").set(bearer(token)).send({ title: "Second Name", slug: "second-name" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ title: "Second Name", slug: "first-name" });
  });

  it("lets only the owner open the dashboard by slug", async () => {
    const owner = await registerOrganiser();
    const other = await registerOrganiser("other@example.com", "Other");
    await create(owner.token, { title: "Mine Only" });
    expect((await api().get("/events/mine-only/dashboard").set(bearer(owner.token))).status).toBe(200);
    expect((await api().get("/events/mine-only/dashboard").set(bearer(other.token))).status).toBe(403);
    expect((await api().get("/events/mine-only/dashboard")).status).toBe(401);
    expect((await api().get("/events/nothing-here/dashboard").set(bearer(owner.token))).status).toBe(404);
  });

  it("gives older events a slug once, oldest first", async () => {
    const old = { imageUrl: "https://images.unsplash.com/x", date: new Date("2030-01-01"), artist: "A", location: "B" };
    // Written past the model, as events were before slugs existed.
    await eventModel.collection.insertMany([
      { ...old, title: "Old Show", createdAt: new Date("2026-02-01"), updatedAt: new Date("2026-02-01") },
      { ...old, title: "Old Show", createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01") },
    ]);
    expect(await fillMissingSlugs(eventModel)).toBe(2);
    const events = await eventModel.find().sort({ createdAt: 1 }).lean();
    expect(events.map((e: any) => e.slug)).toEqual(["old-show", "old-show-2"]);
    expect((events[0] as any).updatedAt).toEqual(new Date("2026-01-01"));
    expect(await fillMissingSlugs(eventModel)).toBe(0);
  });
});
