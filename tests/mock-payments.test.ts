import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import sendMessage from "../services/sms";
import { fetchMock } from "./setup";
import { api, seedEvent, registerOrganiser, eventBody, openGates } from "./helpers";
import { ticketModel } from "../models/tickets";
import { resetProviders } from "../services/providers/registry";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;

beforeAll(() => { process.env.PAYMENTS_MODE = "mock"; resetProviders(); });
afterAll(() => { delete process.env.PAYMENTS_MODE; resetProviders(); });
beforeEach(() => { smsMock.mockReset(); });

async function startPayment(event: any) {
  return api().post("/payments/start").send({ provider: "mock", eventId: String(event._id), packageId: String(event.packages[0]._id), quantity: 1, phone: "79123456" });
}

describe("PAYMENTS_MODE=mock (testing without money)", () => {
  it("accepts the payment without calling a provider and says it is a test", async () => {
    const event = await seedEvent();
    const res = await startPayment(event);
    expect(res.status).toBe(200);
    expect(res.body.refId).toBeTypeOf("string");
    expect(res.body.mock).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports SUCCESSFUL at once, issues the ticket exactly once, and marks it as a test sale", async () => {
    const event = await seedEvent({ title: "Gospel Night Kigali" });
    const { refId } = (await startPayment(event)).body;

    const first = await api().get(`/payments/${refId}`);
    expect(first.status).toBe(200);
    expect(first.body.status).toBe("SUCCESSFUL");
    expect(first.body.mock).toBe(true);
    expect(first.body.tickets).toHaveLength(1);

    const second = await api().get(`/payments/${refId}`);
    expect(second.body.tickets).toHaveLength(1);
    expect(second.body.mock).toBe(true);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await ticketModel.countDocuments()).toBe(1);
    const ticket = await ticketModel.findOne();
    expect(ticket!.momoPayload.mock).toBe(true);
    expect(ticket!.momoPayload.amount).toBe("5000");
    expect(ticket!.momoPayload.payer.partyId).toBe("25779123456");
    expect(String(ticket!.event)).toBe(String(event._id));
    expect(smsMock).toHaveBeenCalledTimes(1);
    expect(smsMock.mock.calls[0][1]).toContain("Gospel Night Kigali");
  });

  it("the ticket opens by its code and is scanned (consumed) by the event owner", async () => {
    const owner = await registerOrganiser("owner@example.com");
    const { body: event } = await api().post("/events")
      .set("Authorization", `Bearer ${owner.token}`).send(eventBody());
    const { tickets } = (await startPayment(event)).body;

    await openGates();
    const opened = await api().get(`/tickets/${tickets[0].code}`);
    expect(opened.body.status).toBe("pending");
    const consumed = await api().post(`/tickets/consume/${tickets[0].code}`)
      .set("Authorization", `Bearer ${owner.token}`);
    expect(consumed.status).toBe(200);
    expect(consumed.body.status).toBe("consumed");
  });

  it("test sales show up on the organiser dashboard as paid revenue", async () => {
    const owner = await registerOrganiser("owner@example.com");
    const { body: event } = await api().post("/events")
      .set("Authorization", `Bearer ${owner.token}`).send(eventBody());
    const { refId } = (await startPayment(event)).body;
    await api().get(`/payments/${refId}`);
    const dash = await api().get(`/events/${event._id}/dashboard`)
      .set("Authorization", `Bearer ${owner.token}`);
    expect(dash.body.totals).toEqual({ tickets: 1, paid: 1, complimentary: 0, revenue: [{ currency: "RWF", amount: 5000, tickets: 1 }], consumed: 0, pending: 1 });
  });

  it("an unknown reference in mock mode is a 404, not a free ticket", async () => {
    const res = await api().get("/payments/does-not-exist");
    expect(res.status).toBe(404);
    expect(await ticketModel.countDocuments()).toBe(0);
  });
});
