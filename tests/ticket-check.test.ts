import { describe, it, expect, vi } from "vitest";
import { api, registerOrganiser, eventBody, openGates } from "./helpers";
import { ticketModel } from "../models/tickets";
import { eventModel } from "../models/events";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

/** Two events of one organiser, each with a free ticket that carries a name, a number and an email. */
async function seed() {
  const owner = await registerOrganiser("owner@example.com");
  const make = async (title: string) => {
    const { body: event } = await api().post("/events").set(bearer(owner.token)).send({ ...eventBody(), title });
    const { body: tickets } = await api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token))
      .send({ packageId: event.packages[0]._id, quantity: 1, name: "Aline Guest", email: "aline@example.com", phone: "25779000001", note: "BANCOBU" });
    return { event, code: tickets[0].code as string };
  };
  const first = await make("First night");
  const second = await make("Second night");
  await openGates();
  const check = (code: unknown, event = first.event) => api().post(`/events/${event._id}/check`).send({ code });
  return { owner, first, second, check };
}

describe("checking a ticket on the public event page", () => {
  it("says a ticket is not used, and tells nothing about its holder", async () => {
    const { first, check } = await seed();
    const res = await check(first.code);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ result: "unused", ticket: `${first.code.slice(0, 4)}-${first.code.slice(4)}`, package: first.event.packages[0].title });
    expect((await ticketModel.findOne({ code: first.code }))!.status).toBe("pending");
  });

  it("takes the code in any case, with a hyphen or spaces", async () => {
    const { first, check } = await seed();
    const typed = ` ${first.code.slice(0, 4).toLowerCase()} - ${first.code.slice(4).toLowerCase()} `;
    expect((await check(typed)).body.result).toBe("unused");
  });

  it("says a ticket admitted at the gate is used, and when", async () => {
    const { owner, first, check } = await seed();
    await api().post(`/tickets/scan/${first.code}`).set(bearer(owner.token));
    const res = await check(first.code);
    expect(res.body.result).toBe("used");
    expect(Date.now() - new Date(res.body.usedAt).getTime()).toBeLessThan(60_000);
  });

  it("gives no time for a ticket used before the time was kept", async () => {
    const { first, check } = await seed();
    await ticketModel.updateOne({ code: first.code }, { status: "consumed" });
    expect((await check(first.code)).body).not.toHaveProperty("usedAt");
  });

  it("calls nonsense, an unknown code and another event's ticket invalid, all alike", async () => {
    const { second, check } = await seed();
    for (const code of ["", "hello", "ZZZZZZZZ", second.code, undefined, { $ne: null }]) {
      const res = await check(code);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ result: "invalid" });
    }
  });

  it("answers for no event the public cannot see", async () => {
    const { first, check } = await seed();
    await eventModel.updateOne({ title: "First night" }, { published: false });
    expect((await check(first.code)).status).toBe(404);
  });
});
