import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, seedEvent } from "./helpers";
import { ticketModel } from "../models/tickets";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

describe("ticket endpoints", () => {
  it("ticket listing filters by event instead of a hardcoded id", async () => {
    const { token } = await registerAndLogin();
    const a = await seedEvent({ title: "A" });
    const b = await seedEvent({ title: "B" });
    await ticketModel.create([
      { number: 1, qrCode: "x", event: a._id },
      { number: 2, qrCode: "x", event: b._id },
      { number: 3, qrCode: "x" },
    ]);
    const all = await api().get("/tickets").set("Authorization", `Bearer ${token}`);
    expect(all.body).toHaveLength(3);
    const onlyA = await api().get(`/tickets?event=${a._id}`).set("Authorization", `Bearer ${token}`);
    expect(onlyA.body.map((t: any) => t.number)).toEqual([1]);
  });

  it("validate and show redirect to the configured web host", async () => {
    await ticketModel.create({ number: 777, qrCode: "x" });
    const validate = await api().get("/tickets/validate/777?showOnly=1");
    expect(validate.status).toBe(302);
    expect(validate.headers.location).toBe("http://web.test/tickets/777?showOnly=1");
    const show = await api().get("/tickets/show/777");
    expect(show.headers.location).toBe("http://web.test/tickets/777?showOnly=1");
  });

  it("tickets sold before codes still open by their number", async () => {
    await ticketModel.create({ number: 888, qrCode: "x", ticketPackage: { title: "VIP", price: 1 } });
    const res = await api().get("/tickets/888");
    expect(res.status).toBe(200);
    expect(res.body.number).toBe(888);
    expect((await api().get("/tickets/1")).status).toBe(404);
  });

  it("consume records the logged-in user and is rejected anonymously", async () => {
    const { token, user } = await registerAndLogin();
    await ticketModel.create({ number: 999, qrCode: "x" });
    expect((await api().post("/tickets/consume/999")).status).toBe(401);
    const res = await api().post("/tickets/consume/999").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("consumed");
    expect(res.body.consumedBy).toBe(user._id);
    const again = await api().post("/tickets/consume/999").set("Authorization", `Bearer ${token}`);
    expect(again.status).toBe(409);
  });

  it("summary counts every paid ticket regardless of date and can filter by event", async () => {
    const { token } = await registerAndLogin();
    const a = await seedEvent({ title: "A" });
    const b = await seedEvent({ title: "B" });
    await ticketModel.create([
      { number: 1, qrCode: "x", event: a._id, ticketPackage: { title: "VIP", price: 20000 }, momoPayload: { amount: "20000" }, createdAt: new Date("2023-01-01") },
      { number: 2, qrCode: "x", event: a._id, ticketPackage: { title: "VIP", price: 20000 }, momoPayload: { amount: "20000" } },
      { number: 3, qrCode: "x", event: b._id, ticketPackage: { title: "Regular", price: 5000 }, momoPayload: { amount: "5000" } },
    ]);
    const all = await api().get("/tickets/summary").set("Authorization", `Bearer ${token}`);
    expect(all.status).toBe(200);
    const vip = all.body.find((r: any) => r.title === "VIP");
    expect(vip.count).toBe(2);
    expect(vip.total).toBe(40000);
    const onlyB = await api().get(`/tickets/summary?event=${b._id}`).set("Authorization", `Bearer ${token}`);
    expect(onlyB.body).toHaveLength(1);
    expect(onlyB.body[0].title).toBe("Regular");
  });
});
