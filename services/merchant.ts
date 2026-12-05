import { paymentModel, PaymentStatuses } from "../models/payments";
import { AuthUser } from "../middleware/auth";
import { settlePayment } from "./payments";
import sendMessage from "./sms";
import { languageFor, type Language } from "./sms/routes";
import { paymentRejectedText } from "./sms/templates";
import { toInternational } from "./tickets";
import { emailPaymentRejected, validEmail } from "./email";
import { tr, trNumber } from "./i18n";

/** A transaction ID as it is stored and compared: no spaces, capitals. Null when it cannot be one. */
export function normaliseTransactionId(value: unknown) {
  const id = String(value ?? "").replace(/\s+/g, "").toUpperCase();
  return /^[A-Z0-9._-]{4,40}$/.test(id) ? id : null;
}

type Result = { code: number; body: any };
const refuse = (code: number, errorMessage: string): Result => ({ code, body: { errorMessage } });

/**
 * The agent has seen the money in the merchant records: issue the tickets. The amount they saw must be
 * the amount due. Only one decision can ever be taken on a payment; approving again only finishes an
 * issue that was interrupted.
 */
export async function approvePayment(refId: string, user: AuthUser, received: unknown): Promise<Result> {
  const payment = await paymentModel.findOne({ refId, provider: "merchant" });
  if (!payment) return refuse(404, tr("Unknown payment reference"));
  const amount = Number(received);
  if (received === "" || received === null || !Number.isFinite(amount) || amount !== payment.amount) {
    const due = `${trNumber(payment.amount ?? 0)} ${payment.currency}`;
    return refuse(400, tr("The amount received must be exactly {amount}. Reject the payment if the buyer sent anything else", { amount: due }));
  }
  const claimed = await paymentModel.findOneAndUpdate(
    { _id: payment._id, status: PaymentStatuses.pending, $or: [{ decision: null }, { decision: "approve" }] },
    { $set: { decision: "approve", reviewedBy: user._id, reviewedAt: new Date(), receivedAmount: amount } },
    { new: true }
  );
  if (!claimed) return refuse(409, tr("This payment has already been dealt with"));
  return settlePayment(claimed, {
    outcome: "successful",
    providerRef: claimed.transactionId ?? undefined,
    amount,
    currency: claimed.currency ?? undefined,
    payerPhone: claimed.phone ?? undefined,
    raw: {},
  });
}

/** No such money in the merchant records: free the seats, and let the transaction ID be entered again. */
export async function rejectPayment(refId: string, user: AuthUser, reason: unknown): Promise<Result> {
  const why = String(reason ?? "").trim().slice(0, 200) || "The payment could not be found in the merchant records"; // stored; the website translates it
  const claimed = await paymentModel.findOneAndUpdate(
    { refId, provider: "merchant", status: PaymentStatuses.pending, decision: null },
    { $set: { decision: "reject", reviewedBy: user._id, reviewedAt: new Date(), rejectionReason: why } },
    { new: true }
  );
  if (!claimed) {
    return (await paymentModel.exists({ refId, provider: "merchant" })) ? refuse(409, tr("This payment has already been dealt with")) : refuse(404, tr("Unknown payment reference"));
  }
  const result = await settlePayment(claimed, { outcome: "failed", reason: why, raw: {} });
  await paymentModel.updateOne({ _id: claimed._id }, { $unset: { claimedTransactionId: "" } });
  const phone = toInternational(claimed.phone);
  if (phone) sendMessage(phone, paymentRejectedText((claimed.language as Language) || languageFor(phone), claimed.transactionId ?? ""), "TIKEVENTZ");
  const email = validEmail(claimed.buyer?.email);
  if (email) void emailPaymentRejected(email, claimed.transactionId ?? "", phone, claimed.language);
  return result;
}
