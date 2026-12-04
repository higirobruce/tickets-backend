import { describe, it, expect, vi } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId, seedDesk } from "./helpers";
import { paymentModel } from "../models/payments";
import { contains, digitsOf, pageOf } from "../services/paging";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const PASSWORD = "pw-123456";

describe("paging helpers", () => {
  it("keeps size and page inside what exists", () => {
    expect(pageOf({}, 0)).toEqual({ size: 10, pages: 1, page: 1, skip: 0 });
    expect(pageOf({ size: "25", page: "2" }, 60)).toEqual({ size: 25, pages: 3, page: 2, skip: 25 });
    expect(pageOf({ size: "7", page: "99" }, 23)).toEqual({ size: 10, pages: 3, page: 3, skip: 20 });
    expect(pageOf({ page: "-3" }, 23).page).toBe(1);
    expect(pageOf({ page: "x" }, 23).page).toBe(1);
  });
  it("matches typed text literally and reads phone numbers as people write them", () => {
    expect(contains("a.b").test("xa.by")).toBe(true);
    expect(contains("a.b").test("axb")).toBe(false);
    expect(contains("(").test("f(x)")).toBe(true);
    expect(digitsOf("+257 79 00-11")).toBe("2577900" + "11");
    expect(digitsOf("abc")).toBeNull();
    expect(digitsOf("7")).toBeNull();
  });
});

/** 23 merchant payments on one event and 2 on another, with an admin, an organiser and an agent on the first event only. */
async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser();
  const make = async (title: string) => (await api().post("/events").set(bearer(owner.token)).send(eventBody({ title, packages: [{ title: "Regular", price: 5000, currency: "BIF" }] }))).body;
  const mine = await make("Lake Party");
  const other = await make("Hill Concert");
  const desk = await seedDesk();
  const res = await api().post("/users/staff").set(bearer(admin.token)).send({ firstName: "Ange", email: "agent@example.com", password: PASSWORD, role: "agent", events: [mine._id], ...desk });
  expect(res.status).toBe(201);
  const agent = (await api().post("/users/login").send({ username: "agent@example.com", password: PASSWORD })).body.token as string;
  const rows: any[] = [];
  const add = (i: number, event: any, over: any = {}) =>
    rows.push({
      refId: `ref-${event.title.slice(0, 1)}-${String(i).padStart(2, "0")}`,
      provider: "merchant",
      merchant: { _id: desk.merchants[0], code: "778899", name: "Merchant 778899" },
      status: "PENDING",
      transactionId: `TX-${event.title.slice(0, 1)}${1000 + i}`,
      amount: 5000,
      currency: "BIF",
      phone: `2577900${1000 + i}`,
      quantity: 1,
      event: dbId(event._id),
      ticketPackage: { title: "Regular", price: 5000, currency: "BIF" },
      buyer: i === 4 ? { name: "Aline Uwase" } : undefined,
      createdAt: new Date(Date.now() - (30 - i) * 60000),
      ...over,
    });
  for (let i = 1; i <= 23; i++) add(i, mine);
  add(1, other);
  add(2, other);
  add(50, mine, { status: "SUCCESSFUL", reviewedBy: dbId(admin.user._id), receivedAmount: 5000, refId: "done-1" });
  add(51, mine, { status: "FAILED", refId: "done-2" });
  await paymentModel.create(rows);
  const waiting = (token: string, query = "") => api().get(`/agent/payments${query}`).set(bearer(token));
  return { admin, owner, mine, other, agent, waiting };
}

describe("the agent's queue", () => {
  it("shows only the agent's events, oldest first, ten at a time, with a total", async () => {
    const w = await world();
    const first = await w.waiting(w.agent);
    expect(first.body).toMatchObject({ total: 23, page: 1, pages: 3, size: 10 });
    expect(first.body.payments).toHaveLength(10);
    expect(first.body.payments[0].transactionId).toBe("TX-L1001");
    const last = await w.waiting(w.agent, "?page=3");
    expect(last.body.payments.map((p: any) => p.transactionId)).toEqual(["TX-L1021", "TX-L1022", "TX-L1023"]);
    expect((await w.waiting(w.agent, "?size=50")).body.payments).toHaveLength(23);
  });

  it("searches by transaction ID, phone, buyer name and event title, without leaving the agent's events", async () => {
    const w = await world();
    const ids = async (q: string) => (await w.waiting(w.agent, `?q=${encodeURIComponent(q)}`)).body.payments.map((p: any) => p.transactionId);
    expect(await ids("tx-l1007")).toEqual(["TX-L1007"]);
    expect(await ids("l1007")).toEqual(["TX-L1007"]);
    expect(await ids("+257 7900 1012")).toEqual(["TX-L1012"]);
    expect(await ids("uwase")).toEqual(["TX-L1004"]);
    expect((await w.waiting(w.agent, "?q=lake")).body.total).toBe(23);
    expect(await ids("TX-H1001")).toEqual([]); // another event's payment
    expect(await ids("hill")).toEqual([]);
    expect(await ids(".*")).toEqual([]);
  });

  it("pages what was decided, newest first, and keeps the totals whole", async () => {
    const w = await world();
    const done = await w.waiting(w.agent, "?view=done&size=10");
    expect(done.body.total).toBe(2);
    expect(done.body.payments.map((p: any) => p.transactionId)).toEqual(["TX-L1051", "TX-L1050"]);
    expect(Array.isArray(done.body.totals)).toBe(true);
    const found = await w.waiting(w.agent, "?view=done&q=1050");
    expect(found.body.payments).toHaveLength(1);
  });

  it("gives the admin every event, and an organiser nothing", async () => {
    const w = await world();
    expect((await w.waiting(w.admin.token)).body.total).toBe(25);
    expect((await w.waiting(w.owner.token)).status).toBe(403);
  });
});

describe("the admin's payment ledger", () => {
  const ledger = (token: string, query = "") => api().get(`/admin/payments${query}`).set(bearer(token));

  it("pages newest first with filters kept", async () => {
    const w = await world();
    const all = await ledger(w.admin.token);
    expect(all.body).toMatchObject({ total: 27, pages: 3, page: 1, size: 10 });
    expect(all.body.payments).toHaveLength(10);
    expect((await ledger(w.admin.token, "?status=PENDING&page=3")).body.payments).toHaveLength(5);
    expect((await ledger(w.admin.token, "?status=FAILED")).body.total).toBe(1);
    expect((await ledger(w.admin.token, "?provider=lumicash")).body.total).toBe(0);
    expect((await ledger(w.admin.token, "?size=25&page=2")).body.payments).toHaveLength(2);
  });

  it("searches by reference, transaction ID, phone and buyer", async () => {
    const w = await world();
    const refs = async (q: string, extra = "") => (await ledger(w.admin.token, `?q=${encodeURIComponent(q)}${extra}`)).body.payments.map((p: any) => p.refId);
    expect(await refs("ref-L-07")).toEqual(["ref-L-07"]);
    expect(await refs("tx-h1002")).toEqual(["ref-H-02"]);
    expect(await refs("2577900" + "1012")).toEqual(["ref-L-12"]);
    expect(await refs("uwase")).toEqual(["ref-L-04"]);
    expect(await refs("tx-l10", "&status=SUCCESSFUL")).toEqual(["done-1"]); // search and filter together
    expect(await refs("tx-h", "&status=SUCCESSFUL")).toEqual([]);
    expect(await refs("nothing at all")).toEqual([]);
  });

  it("is for admins only", async () => {
    const w = await world();
    expect((await ledger(w.agent)).status).toBe(403);
    expect((await ledger(w.owner.token)).status).toBe(403);
  });
});
