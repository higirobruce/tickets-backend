import mongoose from "mongoose";
import { LIVE_TICKETS, ticketModel } from "../models/tickets";
import { Statuses } from "../models/events";
import { PageQuery, contains, digitsOf, pageOf, searchText } from "./paging";
import { isComplimentary, isPaid, paidAmount, paidCurrency, revenueByCurrency } from "./reporting";
import { admitsOf, hasGroups } from "./entry";

const isConsumed = { $cond: [{ $eq: ["$status", Statuses.consumed] }, 1, 0] };

export interface PackageFigures {
  title: string;
  currency: string;
  /** Every ticket of the package, paid or not. */
  count: number;
  paid: number;
  complimentary: number;
  revenue: number;
  consumed: number;
  /** Only for an event with a package that admits several people: the people its tickets admit, and how many are in. */
  seats?: number;
  entered?: number;
}

/**
 * For an event with tickets that admit several people, the people in and the people the tickets admit, in all
 * and for each package row (title and currency, as the rows are). A table counts as every one of its seats.
 */
async function peopleFigures(match: any, event: any) {
  const rows: { _id: { id: unknown; title?: string; currency: string }; tickets: number; used: number; partial: number }[] = await ticketModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: { id: "$ticketPackage._id", title: "$ticketPackage.title", currency: paidCurrency },
        tickets: { $sum: 1 },
        used: { $sum: isConsumed },
        partial: { $sum: { $cond: [{ $eq: ["$status", Statuses.consumed] }, 0, { $ifNull: ["$admitted", 0] }] } },
      },
    },
  ]);
  const byRow = new Map<string, { seats: number; entered: number }>();
  let seats = 0;
  let entered = 0;
  for (const row of rows) {
    const admits = admitsOf({ ticketPackage: { _id: row._id.id } }, event);
    const rowSeats = row.tickets * admits;
    const rowEntered = row.used * admits + Math.min(row.partial, (row.tickets - row.used) * admits);
    const key = `${row._id.title ?? "Unspecified"}\u0000${row._id.currency}`;
    const was = byRow.get(key) || { seats: 0, entered: 0 };
    byRow.set(key, { seats: was.seats + rowSeats, entered: was.entered + rowEntered });
    seats += rowSeats;
    entered += rowEntered;
  }
  return { seats, entered, byRow };
}

export async function eventDashboard(eventId: any, event?: any) {
  const ofEvent = { event: new mongoose.Types.ObjectId(String(eventId)) };
  const match = { ...ofEvent, ...LIVE_TICKETS };

  const [[totals], revenue] = await Promise.all([
    ticketModel.aggregate([
      { $match: match },
      { $group: { _id: null, tickets: { $sum: 1 }, paid: { $sum: isPaid }, complimentary: { $sum: isComplimentary }, consumed: { $sum: isConsumed } } },
    ]),
    revenueByCurrency(match),
  ]);

  // A package title can be sold in more than one currency, so each pair is its own row.
  const byPackage: PackageFigures[] = await ticketModel.aggregate([
    { $match: match },
    {
      $group: {
        _id: { title: "$ticketPackage.title", currency: paidCurrency },
        count: { $sum: 1 },
        paid: { $sum: isPaid },
        complimentary: { $sum: isComplimentary },
        revenue: { $sum: paidAmount },
        consumed: { $sum: isConsumed },
      },
    },
    {
      $project: {
        _id: 0,
        title: { $ifNull: ["$_id.title", "Unspecified"] },
        currency: "$_id.currency",
        count: 1,
        paid: 1,
        complimentary: 1,
        revenue: 1,
        consumed: 1,
      },
    },
    { $sort: { revenue: -1, title: 1 } },
  ]);

  // The latest list still shows a reversed ticket, marked as such.
  const recent = await ticketModel
    .find(ofEvent)
    .sort({ createdAt: -1 })
    .limit(10)
    .select(TICKET_FIELDS);

  const t = totals || { tickets: 0, paid: 0, complimentary: 0, consumed: 0 };
  // Counted in people as well for an event with group tickets; any other event's figures are exactly as before.
  const people = hasGroups(event) ? await peopleFigures(match, event) : null;
  const rows = people
    ? byPackage.map((row) => ({ ...row, ...(people.byRow.get(`${row.title}\u0000${row.currency}`) || { seats: 0, entered: 0 }) }))
    : byPackage;
  return {
    totals: {
      tickets: t.tickets,
      paid: t.paid,
      complimentary: t.complimentary,
      revenue,
      consumed: t.consumed,
      pending: t.tickets - t.consumed,
      ...(people && { seats: people.seats, entered: people.entered }),
    },
    byPackage: rows,
    recent,
  };
}

const TICKET_FIELDS = "number code status complimentary note phone ticketPackage.title payment momoPayload.amount momoPayload.payer.partyId buyer createdAt updatedAt";

/** Which tickets may be printed on paper: complimentary ones that nobody has used yet. */
export const PRINTABLE = { complimentary: true, status: Statuses.pending };

/**
 * The tickets of an event that the organiser's search and filter leave. The search matches a ticket's
 * code (any case, with or without the hyphen), the buyer's phone, name or email, the name on a
 * complimentary ticket, and the package. `status` is "pending" (not used), "consumed" (checked in),
 * "reversed", "paid" or "free"; anything else means all.
 */
function ticketFilter(eventId: any, query: { q?: unknown; status?: unknown }) {
  const filter: any = { event: new mongoose.Types.ObjectId(String(eventId)) };
  const status = String(query.status ?? "");
  if (status === "free") filter.complimentary = true;
  else if (status === "paid") filter.$expr = { $eq: [isPaid, 1] };
  else if (status === Statuses.pending || status === Statuses.consumed || status === "reversed") filter.status = status;

  const text = searchText(query.q);
  if (text) {
    const like = contains(text);
    const code = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
    const digits = digitsOf(text);
    const or: any[] = [{ "buyer.name": like }, { "buyer.email": like }, { "ticketPackage.title": like }, { complimentary: true, note: like }];
    if (/^[0-9A-Z]{2,8}$/.test(code)) or.push({ code: contains(code) });
    if (digits) {
      const phone = contains(digits);
      or.push({ phone }, { "payment.phone": phone }, { "momoPayload.payer.partyId": phone });
      if (digits.length <= 9) or.push({ number: Number(digits), code: { $exists: false } });
    }
    filter.$or = or;
  }
  return filter;
}

/**
 * One page of an event's tickets, newest first, for the organiser's list. `printable` counts those that
 * may be printed: among what the search and filter leave (`matching`), and in the whole event (`total`).
 */
export async function eventTickets(eventId: any, query: PageQuery & { q?: unknown; status?: unknown }) {
  const filter = ticketFilter(eventId, query);
  const total = await ticketModel.countDocuments(filter);
  const { size, pages, page, skip } = pageOf(query, total);
  const [tickets, matching, all] = await Promise.all([
    ticketModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(size).select(TICKET_FIELDS),
    ticketModel.countDocuments({ $and: [filter, PRINTABLE] }),
    ticketModel.countDocuments({ event: filter.event, ...PRINTABLE }),
  ]);
  return { tickets, total, page, pages, size, printable: { matching, total: all } };
}

/** The ids of every ticket that may be printed among what the search and filter leave, newest first. */
export async function printableIds(eventId: any, query: { q?: unknown; status?: unknown }) {
  const found = await ticketModel.find({ $and: [ticketFilter(eventId, query), PRINTABLE] }).sort({ createdAt: -1, _id: -1 }).select("_id").lean();
  return found.map((t: any) => t._id);
}

/** How many tickets of each package have been scanned at the gate, for the event cards. Keyed "eventId:packageId". */
export async function scannedByPackage(eventIds: any[]) {
  const rows: { _id: { event: any; id: any }; scanned: number }[] = await ticketModel.aggregate([
    { $match: { event: { $in: eventIds.map((id) => new mongoose.Types.ObjectId(String(id))) }, status: Statuses.consumed } },
    { $group: { _id: { event: "$event", id: "$ticketPackage._id" }, scanned: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [`${r._id.event}:${r._id.id}`, r.scanned]));
}

/** An event with `scanned` added to each package. */
export function withScanned(event: any, scanned: Map<string, number>) {
  return {
    ...event,
    packages: (event.packages || []).map((p: any) => ({ ...p, scanned: scanned.get(`${event._id}:${p._id}`) ?? 0 })),
  };
}
