import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, seedEvent, registerOrganiser, dbId } from "./helpers";
import { paymentModel } from "../models/payments";
import { publicId } from "../services/publicIds";
import { csvCell } from "../services/csv";
vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function world() {
  const { token } = await registerAndLogin();
  const jazz = await seedEvent({ title: "Jazz Night" });
  const rumba = await seedEvent({ title: "Rumba Night" });
  const add = (refId: string, event: any, status: string, createdAt: string, extra: any = {}) =>
    paymentModel.collection.insertOne({
      refId, provider: "mock", status, amount: 5000, currency: "BIF", phone: "25779000000", quantity: 1,
      event: event._id,
      ticketPackage: { title: "VIP" }, createdAt: new Date(createdAt), updatedAt: new Date(createdAt),
      momoPayload: { Password: "must-not-leak" }, ...extra,
    });
  await add("a", jazz, "SUCCESSFUL", "2030-01-01T10:00:00Z", { buyer: { name: "=cmd|' /C calc'!A0" } });
  await add("b", jazz, "PENDING", "2030-01-02T10:00:00Z");
  await add("c", rumba, "FAILED", "2030-01-03T10:00:00Z", { issueError: "no, answer" });
  await add("d", rumba, "SUCCESSFUL", "2030-01-04T10:00:00Z", { provider: "lumicash" });
  const list = (query = "") => api().get(`/admin/payments${query}`).set(bearer(token));
  const refs = async (query: string) => (await list(query)).body.payments.map((p: any) => p.refId);
  return { token, jazz, rumba, list, refs };
}

describe("the payment ledger's filters, counts and export", () => {
  it("names each payment's event and package, keeping payloads back", async () => {
    const w = await world();
    const res = await w.list();
    expect(res.body.payments[0]).toMatchObject({ refId: "d", eventTitle: "Rumba Night", packageTitle: "VIP", event: publicId(w.rumba._id) });
    expect(JSON.stringify(res.body)).not.toContain("must-not-leak");
  });

  it("filters by event and by dates", async () => {
    const w = await world();
    expect(await w.refs(`?event=${publicId(w.jazz._id)}`)).toEqual(["b", "a"]);
    expect(await w.refs("?from=2030-01-02T00:00:00Z&to=2030-01-04T00:00:00Z")).toEqual(["c", "b"]);
    expect(await w.refs("?from=not-a-date")).toEqual(["d", "c", "b", "a"]);
    expect((await w.list("?event=nothing")).body).toMatchObject({ payments: [], total: 0 });
  });

  it("counts each status under the other filters, whichever status is shown", async () => {
    const w = await world();
    const all = { SUCCESSFUL: 2, PENDING: 1, FAILED: 1, EXPIRED: 0, REVERSED: 0 };
    expect((await w.list()).body.counts).toEqual(all);
    expect((await w.list("?status=FAILED")).body.counts).toEqual(all);
    expect((await w.list(`?event=${publicId(w.rumba._id)}&status=PENDING`)).body.counts).toEqual({ SUCCESSFUL: 1, PENDING: 0, FAILED: 1, EXPIRED: 0, REVERSED: 0 });
    expect((await w.list("?provider=lumicash")).body.counts.SUCCESSFUL).toBe(1);
  });

  it("exports what is filtered as CSV, with formulas made harmless", async () => {
    const w = await world();
    const res = await api().get(`/admin/payments.csv?event=${publicId(w.jazz._id)}&status=SUCCESSFUL`).set(bearer(w.token));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/csv");
    const lines = res.text.trim().split("\n");
    expect(lines[0]).toBe("reference,transaction_id,event,package,provider,status,amount,currency,phone,buyer,quantity,created_at,issue_error,merchant_code,merchant_name");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("a,,Jazz Night,VIP,mock,SUCCESSFUL,5000,BIF,25779000000,'=cmd|' /C calc'!A0,1,2030-01-01 12:00,,,");
    expect(res.text).not.toContain("must-not-leak");
    const everything = await api().get("/admin/payments.csv").set(bearer(w.token));
    expect(everything.text.trim().split("\n")).toHaveLength(5);
    expect(everything.text).toContain('"no, answer"');
  });

  it("is for admins only", async () => {
    await registerAndLogin();
    const { token } = await registerOrganiser();
    expect((await api().get("/admin/payments.csv").set(bearer(token))).status).toBe(403);
    expect((await api().get("/admin/payments.csv")).status).toBe(401);
  });

  it("keeps a spreadsheet from running text as a formula", () => {
    expect(["=1+1", "+1+1", "-x", "@a", "+25779000000"].map(csvCell)).toEqual(["'=1+1", "'+1+1", "'-x", "'@a", "+25779000000"]);
    expect([-5, 0, "plain", undefined].map(csvCell)).toEqual(["-5", "0", "plain", ""]);
  });
});
