import jwt from "jsonwebtoken";
import { describe, expect, it } from "vitest";
import { databaseId, publicId } from "../services/publicIds";
import { api, eventBody, registerOrganiser, dbId } from "./helpers";

describe("stand-ins for database ids", () => {
  const id = "6b0ef12149722a5eefc06622";

  it("are short, repeatable, hold nothing of the id and turn back into it", () => {
    const token = publicId(id);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(publicId(id)).toBe(token);
    expect(databaseId(token)).toBe(id);
    expect(publicId("6b0ef12149722a5eefc06623").slice(0, 8)).not.toBe(token.slice(0, 8));
  });

  it("leave other text alone", () => {
    for (const text of ["lake-night-festival-26", "AAAAAAAAAAAAAAAAAAAAAA", "K70M1F1D", id, "", 5, null]) expect(databaseId(text)).toBeNull();
  });

  it("work wherever a client sends one back", async () => {
    const owner = await registerOrganiser();
    const auth = { Authorization: `Bearer ${owner.token}` };
    const { body: event } = await api().post("/events").set(auth).send(eventBody());
    expect(event._id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect((await api().get(`/events/${event._id}`)).body.title).toBe(event.title);
    expect((await api().get(`/tickets?event=${event._id}`).set(auth)).status).toBe(200);
    // Saving an edit sends package stand-ins back; the packages must keep their identity.
    const saved = await api().put(`/events/${event._id}`).set(auth).send({ packages: event.packages });
    expect(saved.body.packages.map((p: any) => p._id)).toEqual(event.packages.map((p: any) => p._id));
    const comp = await api().post(`/events/${event._id}/complimentary`).set(auth).send({ email: "guest@example.com", packageId: event.packages[1]._id, quantity: 1 });
    expect(comp.status).toBe(201);
  });

  it("are what a login token carries, while older logins keep working", async () => {
    const owner = await registerOrganiser();
    const payload: any = jwt.decode(owner.token);
    expect(payload.sub).toBe(owner.user._id);
    expect(payload.sub).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const old = jwt.sign({ sub: dbId(owner.user._id), role: "organiser" }, process.env.JWT_SECRET!);
    for (const token of [owner.token, old]) {
      expect((await api().get("/users/me").set({ Authorization: `Bearer ${token}` })).status).toBe(200);
    }
  });
});
