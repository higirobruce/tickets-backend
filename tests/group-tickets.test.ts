import { describe, it, expect, vi } from "vitest";
import { api, registerOrganiser, registerAndLogin, eventBody, openGates, dbId } from "./helpers";
import { ticketModel } from "../models/tickets";
import { eventModel } from "../models/events";
import { userModel } from "../models/users";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const packages = (admits: number | null) => [
  { title: "Regular", price: 5000, currency: "BIF" },
  { title: "Table", price: 2000000, currency: "BIF", ...(admits !== null && { admits }) },
];

/** An organiser's event with an ordinary package and a table that admits `admits` people, and a ticket of each. */
async function seed(admits: number | null = 4) {
  const owner = await registerOrganiser("owner@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: packages(admits) }));
  const give = async (index: number, quantity = 1) =>
    (await api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token)).send({ packageId: event.packages[index]._id, quantity, name: "Guest", email: "g@example.com", phone: "25779000001" })).body as any[];
  const [single] = await give(0);
  const [table] = await give(1);
  await openGates();
  const scan = (code: string, body?: object) => api().post(`/tickets/scan/${code}?event=${event._id}`).set(bearer(owner.token)).send(body);
  const look = (code: string) => api().get(`/tickets/scan/${code}?event=${event._id}`).set(bearer(owner.token));
  const count = () => api().get(`/tickets/count?event=${event._id}`).set(bearer(owner.token));
  const check = (code: string) => api().post(`/events/${event._id}/check`).send({ code });
  return { owner, event, single, table, scan, look, count, check, give };
}

describe("a package that admits several people", () => {
  it("is set on the event, one person being the same as nothing, and shown with the package", async () => {
    const owner = await registerOrganiser("owner@example.com");
    const made = await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: packages(8) }));
    expect(made.status).toBe(201);
    expect(made.body.packages.map((p: any) => p.admits)).toEqual([undefined, 8]);
    const edit = (list: any[]) => api().put(`/events/${made.body._id}`).set(bearer(owner.token)).send({ packages: list });
    const one = await edit(made.body.packages.map((p: any) => ({ ...p, admits: 1 })));
    expect(one.status).toBe(200);
    expect(one.body.packages.map((p: any) => p.admits)).toEqual([undefined, undefined]);
    const some = await edit(made.body.packages.map((p: any) => ({ ...p, admits: p.title === "Table" ? "6" : "" })).map((p: any) => ({ ...p, admits: p.admits ? Number(p.admits) : "" })));
    expect(some.body.packages.map((p: any) => p.admits)).toEqual([undefined, 6]);
    expect((await api().get(`/events/${made.body._id}`)).body.packages[1].admits).toBe(6);
  });

  it("is kept when an older page saves the event without knowing about it, and cleared only by saying so", async () => {
    const owner = await registerOrganiser("owner@example.com");
    const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: packages(8) }));
    const save = (list: any[]) => api().put(`/events/${event._id}`).set(bearer(owner.token)).send({ title: "Renamed", packages: list });
    // What an older page sends: the package as it knew it, with no `admits` at all.
    const older = await save(event.packages.map(({ admits: _, ...p }: any) => ({ ...p, price: p.price + 1 })));
    expect(older.status).toBe(200);
    expect(older.body.packages[1].admits).toBe(8);
    expect(older.body.packages[1].price).toBe(2000001);
    const cleared = await save(event.packages.map((p: any) => ({ ...p, admits: null })));
    expect(cleared.body.packages.map((p: any) => p.admits)).toEqual([undefined, undefined]);
  });

  it("is cleaned up when an event is made: nothing stored for one person, nothing for an empty box", async () => {
    const owner = await registerOrganiser("owner@example.com");
    const made = await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: [{ title: "A", price: 1, admits: null }, { title: "B", price: 1, admits: "" }, { title: "C", price: 1, admits: 1 }, { title: "D", price: 1, admits: 3 }] }));
    expect(made.status).toBe(201);
    const stored: any = await eventModel.findById(dbId(made.body._id)).lean();
    expect(stored.packages.map((p: any) => "admits" in p ? p.admits : "none")).toEqual(["none", "none", "none", 3]);
  });

  it("refuses anything but a whole number of people from 1 to 100", async () => {
    const owner = await registerOrganiser("owner@example.com");
    const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: packages(8) }));
    for (const bad of [0, -3, 101, 2.5, "many", true]) {
      const res = await api().put(`/events/${event._id}`).set(bearer(owner.token)).send({ packages: event.packages.map((p: any) => ({ ...p, admits: bad })) });
      expect(res.status, `admits ${JSON.stringify(bad)}`).toBe(400);
    }
    expect((await api().post("/events").set(bearer(owner.token)).send(eventBody({ packages: packages(500) }))).status).toBe(400);
    expect((await eventModel.findById(dbId(event._id)))!.packages[1].admits).toBe(8);
  });

  it("cannot be lowered below the people a ticket has already let in", async () => {
    const { owner, event, table, scan } = await seed(4);
    await scan(table.code, { people: 3 });
    const edit = (admits: number) => api().put(`/events/${event._id}`).set(bearer(owner.token)).send({ packages: event.packages.map((p: any) => (p.title === "Table" ? { ...p, admits } : p)) });
    const refused = await edit(2);
    expect(refused.status).toBe(400);
    expect(refused.body.errorMessage).toMatch(/Table/);
    expect((await edit(1)).status).toBe(400);
    expect((await edit(3)).status).toBe(200);
    expect((await edit(10)).status).toBe(200);
  });
});

describe("tickets that admit one person are untouched", () => {
  it("are admitted at once, by any scanner, with the answers they always had", async () => {
    const { single, event, owner, scan, look, count } = await seed(4);
    const found = await look(single.code);
    expect(found.body).toMatchObject({ admitted: false });
    expect(found.body).not.toHaveProperty("entry");
    // The new scanner asks first; for one person there is nothing to ask.
    const res = await scan(single.code, { ask: true });
    expect(res.status).toBe(200);
    expect(res.body.admitted).toBe(true);
    expect(res.body).not.toHaveProperty("choose");
    expect(res.body).not.toHaveProperty("entry");
    expect(res.body.ticket.status).toBe("consumed");
    const again = await scan(single.code);
    expect(again.status).toBe(409);
    expect(again.body.refusal).toBe("used");
    // The older address as well.
    const second = (await api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token)).send({ packageId: event.packages[0]._id, quantity: 1, name: "B", email: "b@example.com" })).body[0];
    const old = await api().post(`/tickets/consume/${second.code}`).set(bearer(owner.token));
    expect(old.status).toBe(200);
    expect(old.body.status).toBe("consumed");
    expect((await count()).body.admitted).toBe(2);
  });

  it("an event with no group package counts exactly as before", async () => {
    const { count, scan, single } = await seed(null);
    await scan(single.code);
    expect((await count()).body).toEqual({ admitted: 1, total: 2 });
  });

  it("the public check and the ticket page say nothing new for them", async () => {
    const { single, check } = await seed(4);
    expect((await check(single.code)).body).toEqual({ result: "unused", ticket: `${single.code.slice(0, 4)}-${single.code.slice(4)}`, package: "Regular" });
    const page = await api().get(`/tickets/${single.code}`);
    expect(page.body).not.toHaveProperty("admits");
    expect(page.body).not.toHaveProperty("entered");
  });

  it("the attendee export keeps its columns when no package admits several", async () => {
    const { owner, event } = await seed(null);
    const csv = (await api().get(`/events/${event._id}/attendees.csv`).set(bearer(owner.token))).text;
    expect(csv.split("\n")[0].split(",")).toHaveLength(10);
  });
});

describe("at the gate, a ticket that admits several people", () => {
  it("shows how many are in and how many are left when looked up", async () => {
    const { table, look } = await seed(4);
    const res = await look(table.code);
    expect(res.status).toBe(200);
    expect(res.body.entry).toEqual({ admits: 4, entered: 0, remaining: 4 });
    expect(res.body.admitted).toBe(false);
  });

  it("is only used up by its last person, and says what is left each time", async () => {
    const { table, scan } = await seed(4);
    const one = await scan(table.code, { people: 1 });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ admitted: true, people: 1, entry: { admits: 4, entered: 1, remaining: 3 } });
    expect(one.body.ticket.status).toBe("pending");
    const two = await scan(table.code, { people: 2 });
    expect(two.body.entry).toEqual({ admits: 4, entered: 3, remaining: 1 });
    expect(two.body.ticket.status).toBe("pending");
    const last = await scan(table.code, { people: 1 });
    expect(last.body.entry).toEqual({ admits: 4, entered: 4, remaining: 0 });
    expect(last.body.ticket.status).toBe("consumed");
    expect(last.body.ticket.consumedAt).toBeTruthy();
    const more = await scan(table.code, { people: 1 });
    expect(more.status).toBe(409);
    expect(more.body.refusal).toBe("used");
    expect((await ticketModel.findOne({ code: table.code }))!.admitted).toBe(4);
  });

  it("lets a scanner that asks first choose, and admits nobody until it does", async () => {
    const { table, scan } = await seed(4);
    const asked = await scan(table.code, { ask: true });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ admitted: false, choose: true, entry: { admits: 4, entered: 0, remaining: 4 } });
    expect((await ticketModel.findOne({ code: table.code }))!.admitted ?? 0).toBe(0);
    const chosen = await scan(table.code, { ask: true, people: 4 });
    expect(chosen.body.admitted).toBe(true);
    expect(chosen.body.ticket.status).toBe("consumed");
  });

  it("lets in one person per scan for a scanner that does not know about groups", async () => {
    const { table, scan } = await seed(3);
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await scan(table.code)).status);
    expect(results).toEqual([200, 200, 200, 409]);
    expect((await ticketModel.findOne({ code: table.code }))!.status).toBe("consumed");
  });

  it("the older address lets in one person at a time", async () => {
    const { table, owner } = await seed(2);
    const first = await api().post(`/tickets/consume/${table.code}`).set(bearer(owner.token));
    expect(first.body.status).toBe("pending");
    expect(first.body.admitted).toBe(1);
    expect((await api().post(`/tickets/consume/${table.code}`).set(bearer(owner.token))).body.status).toBe("consumed");
    expect((await api().post(`/tickets/consume/${table.code}`).set(bearer(owner.token))).status).toBe(409);
  });

  it("refuses more people than are left, or a number that is not a number of people", async () => {
    const { table, scan } = await seed(4);
    await scan(table.code, { people: 3 });
    const over = await scan(table.code, { people: 2 });
    expect(over.status).toBe(409);
    expect(over.body.refusal).toBe("too-many");
    expect(over.body.errorMessage).toMatch(/1/);
    expect(over.body.entry.remaining).toBe(1);
    for (const bad of [0, -1, 1.5, "2", null, true]) {
      const res = await scan(table.code, { people: bad });
      expect(res.status, `people ${JSON.stringify(bad)}`).toBe(400);
      expect(res.body.refusal).toBe("count");
    }
    expect((await ticketModel.findOne({ code: table.code }))!.admitted).toBe(3);
  });

  it("never lets in more than it admits when gates scan at the same moment", async () => {
    const { table, scan } = await seed(4);
    const results = await Promise.all(Array.from({ length: 8 }, () => scan(table.code, { people: 1 })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(4);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    const saved: any = await ticketModel.findOne({ code: table.code }).lean();
    expect(saved.admitted).toBe(4);
    expect(saved.status).toBe("consumed");
    expect(saved.entries).toHaveLength(4);
  });

  it("keeps a record of every entry: when, by whom and how many", async () => {
    const { table, scan, owner } = await seed(5);
    await scan(table.code, { people: 2 });
    await scan(table.code, { people: 3 });
    const saved: any = await ticketModel.findOne({ code: table.code }).lean();
    expect(saved.entries.map((e: any) => e.count)).toEqual([2, 3]);
    expect(String(saved.entries[0].by)).toBe(String((await userModel.findOne({ email: "owner@example.com" }))!._id));
    expect(Date.now() - new Date(saved.entries[0].at).getTime()).toBeLessThan(60_000);
    expect(owner.token).toBeTruthy();
  });

  it("only works for staff of that event, as every ticket does", async () => {
    const { event, table, owner } = await seed(4);
    await api().post("/users/staff").set(bearer(owner.token)).send({ firstName: "Far", email: "far@example.com", password: "pw-123456", events: [] });
    const far = (await api().post("/users/login").send({ username: "far@example.com", password: "pw-123456" })).body.token;
    expect((await api().post(`/tickets/scan/${table.code}?event=${event._id}`).set(bearer(far)).send({ people: 1 })).status).toBe(403);
    expect((await ticketModel.findOne({ code: table.code }))!.admitted ?? 0).toBe(0);
  });

  it("counts people as well as tickets, for the event's gate", async () => {
    const { count, scan, table, single, give } = await seed(4);
    const [second] = await give(1);
    await scan(single.code);
    await scan(table.code, { people: 3 });
    await scan(second.code, { people: 4 });
    const res = (await count()).body;
    // Three tickets: one single (used), a table with 3 of 4 in, a table used up.
    expect(res).toEqual({ admitted: 2, total: 3, entered: 1 + 3 + 4, seats: 1 + 4 + 4 });
  });
});

describe("the organiser's dashboard", () => {
  const dashboard = (owner: any, event: any) => api().get(`/events/${event._id}/dashboard`).set(bearer(owner.token));

  it("counts people as well as tickets for an event with a group package", async () => {
    const { owner, event, scan, table, single, give } = await seed(4);
    const [second] = await give(1);
    await scan(single.code);
    await scan(table.code, { people: 3 });
    await scan(second.code, { people: 4 });
    const { totals, byPackage } = (await dashboard(owner, event)).body;
    // Tickets as they were: three of them, two used up.
    expect(totals).toMatchObject({ tickets: 3, consumed: 2, pending: 1 });
    // People: one single, three of a table's four, a whole table.
    expect(totals).toMatchObject({ entered: 1 + 3 + 4, seats: 1 + 4 + 4 });
    expect(byPackage.find((r: any) => r.title === "Regular")).toMatchObject({ entered: 1, seats: 1 });
    expect(byPackage.find((r: any) => r.title === "Table")).toMatchObject({ entered: 7, seats: 8 });
  });

  it("is unchanged for an event with no group package", async () => {
    const { owner, event, scan, single } = await seed(null);
    await scan(single.code);
    const { totals, byPackage } = (await dashboard(owner, event)).body;
    expect(totals).toMatchObject({ tickets: 2, consumed: 1, pending: 1 });
    expect(totals).not.toHaveProperty("seats");
    expect(totals).not.toHaveProperty("entered");
    for (const row of byPackage) expect(row).not.toHaveProperty("seats");
  });
});

describe("what everyone else sees of such a ticket", () => {
  it("the public check says it is still good while people are left, and how many came in", async () => {
    const { table, scan, check } = await seed(4);
    await scan(table.code, { people: 3 });
    expect((await check(table.code)).body).toMatchObject({ result: "unused", package: "Table", admits: 4, entered: 3 });
    await scan(table.code, { people: 1 });
    const used = (await check(table.code)).body;
    expect(used).toMatchObject({ result: "used", admits: 4, entered: 4 });
    expect(used.usedAt).toBeTruthy();
  });

  it("the buyer's ticket page says how many it admits and how many came in", async () => {
    const { table, scan } = await seed(4);
    await scan(table.code, { people: 2 });
    const page = (await api().get(`/tickets/${table.code}`)).body;
    expect(page).toMatchObject({ admits: 4, entered: 2, status: "pending" });
    expect(page).not.toHaveProperty("entries");
    expect(page).not.toHaveProperty("buyer");
  });

  it("the attendee export gains two columns for such an event", async () => {
    const { owner, event, table, scan } = await seed(4);
    await scan(table.code, { people: 2 });
    const rows = (await api().get(`/events/${event._id}/attendees.csv`).set(bearer(owner.token))).text.trim().split("\n").map((l) => l.split(","));
    expect(rows[0].slice(-2)).toEqual(["admits", "entered"]);
    const table_ = rows.find((r) => r[1] === "Table")!;
    expect(table_.slice(-2)).toEqual(["4", "2"]);
    expect(rows.find((r) => r[1] === "Regular")!.slice(-2)).toEqual(["1", "0"]);
  });
});

describe("tickets sold before the number was set", () => {
  it("follow the package as it is now, and a ticket already used stays used", async () => {
    const { owner, event, table, scan, single } = await seed(null);
    // Sold while the table admitted one person: scanned once, and the other is untouched.
    const { body: second } = await api().post(`/events/${event._id}/complimentary`).set(bearer(owner.token)).send({ packageId: event.packages[1]._id, quantity: 1, name: "B", email: "b@example.com" });
    await scan(table.code);
    expect((await ticketModel.findOne({ code: table.code }))!.status).toBe("consumed");
    const edit = await api().put(`/events/${event._id}`).set(bearer(owner.token)).send({ packages: event.packages.map((p: any) => (p.title === "Table" ? { ...p, admits: 8 } : p)) });
    expect(edit.status).toBe(200);
    // Used before, so still used; the other now admits eight.
    expect((await scan(table.code, { people: 1 })).body.refusal).toBe("used");
    const look = await api().get(`/tickets/scan/${second[0].code}?event=${event._id}`).set(bearer(owner.token));
    expect(look.body.entry).toEqual({ admits: 8, entered: 0, remaining: 8 });
    expect((await scan(second[0].code, { people: 8 })).body.ticket.status).toBe("consumed");
    expect((await scan(single.code)).status).toBe(200);
  });

  it("a registered organiser's other events are not affected by this one's package", async () => {
    const { owner, event, table } = await seed(4);
    const { body: other } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Other", packages: packages(null) }));
    const { body: given } = await api().post(`/events/${other._id}/complimentary`).set(bearer(owner.token)).send({ packageId: other.packages[1]._id, quantity: 1, name: "C", email: "c@example.com" });
    const res = await api().get(`/tickets/scan/${given[0].code}`).set(bearer(owner.token));
    expect(res.body).not.toHaveProperty("entry");
    expect(table.code).toBeTruthy();
    expect(event._id).toBeTruthy();
  });
});

describe("a full admin at the gate", () => {
  it("can admit people for any event", async () => {
    const admin = await registerAndLogin("admin@example.com"); // the first account, so it is the admin
    const { table, event } = await seed(3);
    const res = await api().post(`/tickets/scan/${table.code}?event=${event._id}`).set(bearer(admin.token)).send({ people: 2 });
    expect(res.status).toBe(200);
    expect(res.body.entry.remaining).toBe(1);
  });
});
