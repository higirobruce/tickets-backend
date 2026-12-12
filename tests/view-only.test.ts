import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

async function setup() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody());
  const setViewOnly = (viewOnly: unknown, token = admin.token) =>
    api().put(`/admin/users/${owner.user._id}/view-only`).set(bearer(token)).send({ viewOnly });
  return { admin, owner, event, setViewOnly };
}

describe("view-only organisers", () => {
  it("lets an admin switch an organiser to view only and back, with no new login needed", async () => {
    const { owner, event, setViewOnly } = await setup();

    const on = await setViewOnly(true);
    expect(on.status).toBe(200);
    expect(on.body.viewOnly).toBe(true);

    // The login they already hold is stopped from changing things at once.
    const edit = await api().put(`/events/${event._id}`).set(bearer(owner.token)).send({ title: "Changed" });
    expect(edit.status).toBe(403);
    expect(edit.body.errorMessage).toMatch(/can only view/i);

    const off = await setViewOnly(false);
    expect(off.body.viewOnly).toBeFalsy();
    expect((await api().put(`/events/${event._id}`).set(bearer(owner.token)).send({ title: "Changed" })).status).toBe(200);
  });

  it("lets them read everything of theirs", async () => {
    const { owner, event, setViewOnly } = await setup();
    await setViewOnly(true);
    for (const path of ["/users/me", "/events", `/events/${event._id}`, `/events/${event._id}/dashboard`, `/events/${event._id}/tickets`, "/users/staff"]) {
      const res = await api().get(path).set(bearer(owner.token));
      expect(res.status, path).toBe(200);
    }
    const me = await api().get("/users/me").set(bearer(owner.token));
    expect(me.body.viewOnly).toBe(true);
  });

  it("refuses every kind of change", async () => {
    const { owner, event, setViewOnly } = await setup();
    await setViewOnly(true);
    const attempts = [
      api().post("/events").send(eventBody()),
      api().put(`/events/${event._id}`).send({ title: "Changed" }),
      api().post(`/events/${event._id}/status`).send({ status: "closed" }),
      api().post(`/events/${event._id}/complimentary`).send({ email: "guest@example.com", packageId: event.packages[0]._id, quantity: 1 }),
      api().post(`/events/${event._id}/tickets/cancel`).send({ ids: ["x"], reason: "Mistake made" }),
      api().post("/users/staff").send({ firstName: "G", email: "g@x.com", password: "pw-123456" }),
      api().post("/organiser/users").send({ firstName: "M", email: "m@x.com", rights: ["events.view"] }),
    ];
    for (const attempt of attempts) {
      const res = await attempt.set(bearer(owner.token));
      expect(res.status, `${res.request.method} ${res.request.url}`).toBe(403);
      expect(res.body.errorMessage).toMatch(/can only view/i);
    }
  });

  it("still lets them change their own password", async () => {
    const { owner, setViewOnly } = await setup();
    await setViewOnly(true);
    const res = await api().post("/users/password").set(bearer(owner.token)).send({ current: "pw-123456", password: "another-pw-1" });
    expect(res.status).toBe(200);
  });

  it("is French for a French reader", async () => {
    const { owner, event, setViewOnly } = await setup();
    await setViewOnly(true);
    const res = await api().put(`/events/${event._id}`).set({ ...bearer(owner.token), "X-Language": "fr" }).send({ title: "Changed" });
    expect(res.status).toBe(403);
    expect(res.body.errorMessage).toMatch(/consultation seule/i);
  });

  it("is for admins and platform users with the organisers right, and for organisers only", async () => {
    const { owner, admin, setViewOnly } = await setup();
    expect((await setViewOnly(true, owner.token)).status).toBe(403);
    expect((await setViewOnly("yes")).status).toBe(400);
    const onAdmin = await api().put(`/admin/users/${admin.user._id}/view-only`).set(bearer(admin.token)).send({ viewOnly: true });
    expect(onAdmin.status).toBe(400);
    const unknown = await api().put("/admin/users/000000000000000000000000/view-only").set(bearer(admin.token)).send({ viewOnly: true });
    expect(unknown.status).toBe(404);
  });
});
