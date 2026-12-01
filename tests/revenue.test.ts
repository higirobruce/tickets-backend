import { describe, it, expect, vi } from "vitest";
import { api, registerOrganiser, eventBody, registerAndLogin, dbId, fromApi } from "./helpers";
import { ticketModel } from "../models/tickets";
import { resetProviders } from "../services/providers/registry";
vi.mock("../services/sms", () => ({ default: vi.fn() }));

async function eventWithMixedSales() {
  const owner = await registerOrganiser();
  const { body: event } = await api().post("/events").set("Authorization", `Bearer ${owner.token}`)
    .send(eventBody({ packages: [{ title: "Regular", price: 5000, currency: "RWF" }, { title: "VIP", price: 7000, currency: "BIF" }] }));
  await ticketModel.create({ number: 10000001, qrCode: "x", event: dbId(event._id), ticketPackage: fromApi(event.packages[0]), momoPayload: { amount: "5000", payer: { partyId: "250788123456" } } });
  await ticketModel.create({ number: 10000002, qrCode: "x", event: dbId(event._id), ticketPackage: fromApi(event.packages[1]), payment: { provider: "lumicash", amount: 7000, currency: "BIF", phone: "25768191919" } });
  await ticketModel.create({ number: 10000003, qrCode: "x", event: dbId(event._id), ticketPackage: fromApi(event.packages[1]), payment: { provider: "lumicash", amount: 7000, currency: "BIF", phone: "25768191919" } });
  return { owner, event };
}

describe("revenue per currency", () => {
  it("the event dashboard reports one line per currency", async () => {
    const { owner, event } = await eventWithMixedSales();
    const dash = await api().get(`/events/${event._id}/dashboard`).set("Authorization", `Bearer ${owner.token}`);
    expect(dash.body.totals.revenue).toEqual([{ currency: "BIF", amount: 14000, tickets: 2 }, { currency: "RWF", amount: 5000, tickets: 1 }]);
    expect(dash.body.totals.paid).toBe(3);
    expect(dash.body.byPackage).toEqual(expect.arrayContaining([expect.objectContaining({ title: "VIP", currency: "BIF", revenue: 14000 })]));
    expect(dash.body.recent[0].payment.phone).toBe("25768191919");
  });
  it("the admin overview and organiser rows use the same shape", async () => {
    const admin = await registerAndLogin("admin@example.com");
    await eventWithMixedSales();
    const o = await api().get("/admin/overview").set("Authorization", `Bearer ${admin.token}`);
    expect(o.body.totals.revenue).toEqual([{ currency: "BIF", amount: 14000, tickets: 2 }, { currency: "RWF", amount: 5000, tickets: 1 }]);
    expect(o.body.organisers[0].revenue).toEqual(o.body.totals.revenue);
  });
  it("an order of several tickets counts its money once", async () => {
    process.env.PAYMENTS_MODE = "mock";
    resetProviders();
    const owner = await registerOrganiser();
    const { body: event } = await api().post("/events").set("Authorization", `Bearer ${owner.token}`).send(eventBody());
    const paid = await api().post("/payments/start")
      .send({ provider: "mock", eventId: event._id, packageId: event.packages[0]._id, quantity: 3, phone: "79123456" });
    delete process.env.PAYMENTS_MODE;
    resetProviders();
    expect(paid.body.tickets).toHaveLength(3);

    const dash = await api().get(`/events/${event._id}/dashboard`).set("Authorization", `Bearer ${owner.token}`);
    expect(dash.body.totals.revenue).toEqual([{ currency: "RWF", amount: 15000, tickets: 3 }]);
    expect(dash.body.byPackage).toEqual([expect.objectContaining({ title: "Regular", count: 3, revenue: 15000 })]);
    expect(dash.body.recent.map((t: any) => t.payment.amount)).toEqual([5000, 5000, 5000]);
  });
  it("the attendee CSV shows Lumicash phones and amounts", async () => {
    const { owner, event } = await eventWithMixedSales();
    const csv = await api().get(`/events/${event._id}/attendees.csv`).set("Authorization", `Bearer ${owner.token}`);
    expect(csv.text).toContain("+25768191919"); expect(csv.text).toContain("7000");
  });
});
