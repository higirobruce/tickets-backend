import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import sendMessage from "../services/sms";
import { api, seedEvent } from "./helpers";
import { ticketModel } from "../models/tickets";
import { resetProviders } from "../services/providers/registry";
import { MAX_QUANTITY } from "../services/payments";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;

beforeAll(() => { process.env.PAYMENTS_MODE = "mock"; resetProviders(); });
afterAll(() => { delete process.env.PAYMENTS_MODE; resetProviders(); });
beforeEach(() => { smsMock.mockReset(); });

const buy = (event: any, quantity: unknown, phone = "79123456") =>
  api().post("/payments/start").send({ provider: "mock", eventId: String(event._id), packageId: String(event.packages[0]._id), quantity, phone });

describe("an order of several tickets", () => {
  it("sends one SMS for every ticket, each with its own link, so they can be forwarded one by one", async () => {
    const event = await seedEvent({ title: "Buja Fest" });
    const { refId } = (await buy(event, 4)).body;
    const res = await api().get(`/payments/${refId}`);
    expect(res.body.tickets).toHaveLength(4);
    expect(smsMock).toHaveBeenCalledTimes(4);
    const messages = smsMock.mock.calls.map(([, text]) => String(text));
    for (const [to] of smsMock.mock.calls) expect(to).toBe("+25779123456");
    const links = messages.map((m) => m.match(/web\.test\/t\/([0-9A-Z]{8})/)![1]);
    expect(new Set(links).size).toBe(4); // four different links
    const codes = (await ticketModel.find()).map((t: any) => t.code).sort();
    expect([...links].sort()).toEqual(codes); // and they are the four tickets' own codes
    expect(new Set(messages).size).toBe(4); // so no two messages are alike
  });

  it("is polled again without sending the messages twice", async () => {
    const event = await seedEvent();
    const { refId } = (await buy(event, 3)).body;
    await api().get(`/payments/${refId}`);
    await api().get(`/payments/${refId}`);
    expect(smsMock).toHaveBeenCalledTimes(3);
    expect(await ticketModel.countDocuments()).toBe(3);
  });

  it("may hold up to ten tickets, and no more", async () => {
    expect(MAX_QUANTITY).toBe(10);
    const event = await seedEvent();
    const { refId } = (await buy(event, 10)).body;
    expect((await api().get(`/payments/${refId}`)).body.tickets).toHaveLength(10);
    expect(smsMock).toHaveBeenCalledTimes(10);
    const more = (await buy(event, 25)).body.refId; // asking for more is held at ten
    expect((await api().get(`/payments/${more}`)).body.tickets).toHaveLength(10);
  });

  it("cannot take more than what is left", async () => {
    const event = await seedEvent({ packages: [{ title: "VIP", price: 10000, currency: "RWF", capacity: 8 }] });
    expect((await buy(event, 5)).status).toBe(200);
    const res = await buy(event, 5);
    expect(res.status).toBe(409);
    expect(res.body.errorMessage).toMatch(/Only 3 left/);
    expect(res.body.remaining).toBe(3);
  });
});
