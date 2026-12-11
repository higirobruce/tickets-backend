import mongoose from "mongoose";
import { paymentModel, PaymentStatuses } from "../models/payments";

/**
 * Payments that may be the one an agent is about to record. Only an identical transaction ID is refused
 * outright; the same money typed a little differently ("T2026121114040" for "2026121114040", or cut short)
 * gets through, so the agent is shown these and asked.
 */
const SAME_AMOUNT_MINUTES = 5;
const SAME_ID_DAYS = 30;
/** Shorter than this, two IDs sharing a beginning means nothing. */
const MIN_DIGITS = 10;

const digitsOnly = (id: unknown) => String(id ?? "").replace(/\D/g, "");

export function looksLikeSameId(a: unknown, b: unknown) {
  const [x, y] = [digitsOnly(a), digitsOnly(b)];
  if (x.length < MIN_DIGITS || y.length < MIN_DIGITS) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/** `transactionId` as stored. An identical one is left out: it is refused with its own message. */
export async function similarPayments(merchantId: string, transactionId: string, amount: number) {
  const now = Date.now();
  const lately = new Date(now - SAME_AMOUNT_MINUTES * 60 * 1000);
  const recent: any[] = await paymentModel
    .find({
      provider: "merchant",
      status: { $in: [PaymentStatuses.pending, PaymentStatuses.issuing, PaymentStatuses.successful] },
      createdAt: { $gte: new Date(now - SAME_ID_DAYS * 24 * 60 * 60 * 1000) },
      transactionId: { $ne: transactionId },
    })
    .select("refId transactionId amount currency phone createdAt merchant")
    .sort({ createdAt: -1 })
    .lean();
  const code = new mongoose.Types.ObjectId(merchantId);
  return recent
    .filter((p) => looksLikeSameId(p.transactionId, transactionId) || (p.amount === amount && p.createdAt >= lately && code.equals(p.merchant?._id)))
    .slice(0, 5)
    .map((p) => ({ refId: p.refId, transactionId: p.transactionId, amount: p.amount, currency: p.currency, phone: p.phone, createdAt: p.createdAt }));
}
