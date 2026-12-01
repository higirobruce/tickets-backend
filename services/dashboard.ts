import mongoose from "mongoose";
import { ticketModel } from "../models/tickets";
import { Statuses } from "../models/events";
import { PageQuery, contains, digitsOf, pageOf, searchText } from "./paging";
import { isPaid, paidAmount, paidCurrency, revenueByCurrency } from "./reporting";

const isConsumed = { $cond: [{ $eq: ["$status", Statuses.consumed] }, 1, 0] };

export interface PackageFigures {
  title: string;
  currency: string;
  count: number;
  revenue: number;
  consumed: number;
}

export async function eventDashboard(eventId: any) {
  const match = { event: new mongoose.Types.ObjectId(String(eventId)) };

  const [[totals], revenue] = await Promise.all([
    ticketModel.aggregate([
      { $match: match },
      { $group: { _id: null, tickets: { $sum: 1 }, paid: { $sum: isPaid }, consumed: { $sum: isConsumed } } },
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
        revenue: 1,
        consumed: 1,
      },
    },
    { $sort: { revenue: -1, title: 1 } },
  ]);

  const recent = await ticketModel
    .find(match)
    .sort({ createdAt: -1 })
    .limit(10)
    .select(TICKET_FIELDS);

  const t = totals || { tickets: 0, paid: 0, consumed: 0 };
  return {
    totals: {
      tickets: t.tickets,
      paid: t.paid,
      revenue,
      consumed: t.consumed,
      pending: t.tickets - t.consumed,
    },
    byPackage,
    recent,
  };
}

const TICKET_FIELDS = "number code status complimentary ticketPackage.title payment momoPayload.amount momoPayload.payer.partyId buyer createdAt updatedAt";

/**
 * One page of an event's tickets, newest first, for the organiser's list. The search matches a ticket's
 * code (any case, with or without the hyphen), the buyer's phone, name or email, and the package.
 * `status` is "pending" (not used), "consumed" (checked in) or "free"; anything else means all.
 */
export async function eventTickets(eventId: any, query: PageQuery & { q?: unknown; status?: unknown }) {
  const filter: any = { event: new mongoose.Types.ObjectId(String(eventId)) };
  const status = String(query.status ?? "");
  if (status === "free") filter.complimentary = true;
  else if (status === Statuses.pending || status === Statuses.consumed) filter.status = status;

  const text = searchText(query.q);
  if (text) {
    const like = contains(text);
    const code = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
    const digits = digitsOf(text);
    const or: any[] = [{ "buyer.name": like }, { "buyer.email": like }, { "ticketPackage.title": like }];
    if (/^[0-9A-Z]{2,8}$/.test(code)) or.push({ code: contains(code) });
    if (digits) {
      const phone = contains(digits);
      or.push({ "payment.phone": phone }, { "momoPayload.payer.partyId": phone });
      if (digits.length <= 9) or.push({ number: Number(digits), code: { $exists: false } });
    }
    filter.$or = or;
  }

  const total = await ticketModel.countDocuments(filter);
  const { size, pages, page, skip } = pageOf(query, total);
  const tickets = await ticketModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(size).select(TICKET_FIELDS);
  return { tickets, total, page, pages, size };
}
