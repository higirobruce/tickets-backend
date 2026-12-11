import mongoose from "mongoose";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { isObjectId } from "./slugs";
import { contains, digitsOf, pageOf, searchText } from "./paging";
import { formatStamp } from "./format";
import { csvFile } from "./csv";
import { msg, tr } from "./i18n";

/** The most rows one export holds, newest first. */
export const EXPORT_LIMIT = 10000;

/** The statuses counted above the list. */
const COUNTED = [PaymentStatuses.successful, PaymentStatuses.pending, PaymentStatuses.failed, PaymentStatuses.expired, PaymentStatuses.reversed];

/** `select` is an allowlist so request/response payloads (which hold credentials) never leave the server. */
const FIELDS = "refId provider providerRef transactionId status amount currency phone event ticketPackage.title quantity merchant.code merchant.name issueError releasedBy releasedAt reversal createdAt updatedAt";

const dateOf = (value: unknown) => {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return isNaN(date.getTime()) ? null : date;
};

/**
 * What the admin asked to see, apart from the status. The search matches the reference, the transaction
 * ID, the phone, the buyer's name and the merchant's code or name; `from` (included) and `to` (excluded) are instants.
 * Null when `event` names no event.
 */
export function ledgerFilter(query: Record<string, unknown>): Record<string, any> | null {
  const { provider, event } = query;
  const filter: Record<string, any> = {};
  if (typeof provider === "string" && provider) filter.provider = provider;
  if (typeof event === "string" && event) {
    if (!isObjectId(event)) return null;
    filter.event = new mongoose.Types.ObjectId(event); // aggregation does not cast it
  }
  const from = dateOf(query.from);
  const to = dateOf(query.to);
  if (from || to) filter.createdAt = { ...(from && { $gte: from }), ...(to && { $lt: to }) };
  const text = searchText(query.q);
  if (text) {
    const digits = digitsOf(text);
    filter.$or = [
      { refId: contains(text) },
      { transactionId: contains(text) },
      { "buyer.name": contains(text) },
      { "merchant.code": contains(text) },
      { "merchant.name": contains(text) },
      ...(digits ? [{ phone: contains(digits) }] : []),
    ];
  }
  return filter;
}

const withStatus = (filter: Record<string, any>, status: unknown) =>
  typeof status === "string" && status ? { ...filter, status } : filter;

/** A payment as the admin reads it: the event stays an id, with the event's and package's names beside it. */
function row(payment: any) {
  const { event, ticketPackage, reversal, ...rest } = payment.toObject();
  const by = reversal?.by;
  return {
    ...rest,
    event: event?._id ?? event,
    eventTitle: event?.title,
    packageTitle: ticketPackage?.title,
    ...(reversal && { reversal: { at: reversal.at, reason: reversal.reason, by: by ? [by.firstName, by.lastName].filter(Boolean).join(" ") || by.email : undefined } }),
  };
}

const find = (filter: Record<string, any>) =>
  paymentModel.find(filter).select(FIELDS).populate("event", "title").populate("reversal.by", "firstName lastName email").sort({ createdAt: -1, _id: -1 });

/** A page of payments, newest first, and how many of each status the other filters leave. */
export async function ledgerPage(query: Record<string, unknown>) {
  const base = ledgerFilter(query);
  const counts: Record<string, number> = Object.fromEntries(COUNTED.map((s) => [s, 0]));
  if (!base) return { payments: [], total: 0, page: 1, pages: 1, size: pageOf(query, 0).size, counts };

  const filter = withStatus(base, query.status);
  const [total, grouped] = await Promise.all([
    paymentModel.countDocuments(filter),
    paymentModel.aggregate([{ $match: base }, { $group: { _id: "$status", n: { $sum: 1 } } }]),
  ]);
  for (const g of grouped) if (g._id in counts) counts[g._id] = g.n;
  const { size, pages, page, skip } = pageOf(query, total);
  const payments = await find(filter).skip(skip).limit(size);
  return { payments: payments.map(row), total, page, pages, size, counts };
}

/** The same list, whole, as a spreadsheet. */
export async function ledgerCsv(query: Record<string, unknown>) {
  const base = ledgerFilter(query);
  const payments = base ? await find(withStatus(base, query.status)).select("buyer").limit(EXPORT_LIMIT) : [];
  const headings = [msg("reference"), msg("transaction_id"), msg("event"), msg("package"), msg("provider"), msg("status"), msg("amount"), msg("currency"), msg("phone"), msg("buyer"), msg("quantity"), msg("created_at"), msg("issue_error"), msg("merchant_code"), msg("merchant_name")];
  const rows: any[][] = [headings.map((heading) => tr(heading))];
  for (const p of payments as any[]) {
    rows.push([p.refId, p.transactionId, p.event?.title, p.ticketPackage?.title, p.provider, tr(p.status ?? ""), p.amount, p.currency, p.phone, p.buyer?.name, p.quantity, p.createdAt ? formatStamp(p.createdAt) : "", p.issueError, p.merchant?.code, p.merchant?.name]);
  }
  return csvFile(rows);
}
