import { AuthUser } from "../middleware/auth";
import { emailModel, EmailStatuses } from "../models/emails";
import { eventModel } from "../models/events";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { Statuses, ticketModel } from "../models/tickets";
import { userModel } from "../models/users";
import { emailPaymentReversed, validEmail } from "./email";
import { msg, tr } from "./i18n";
import sendMessage from "./sms";
import { languageFor, type Language } from "./sms/routes";
import { paymentReversedText } from "./sms/templates";
import { ticketRef } from "./ticketCodes";
import { toInternational } from "./tickets";
import { validPassword } from "./users";

/**
 * Taking back a confirmed merchant payment, such as one entered twice. Its tickets stop working and stop
 * counting, the places go back on sale and the buyer is told. Nothing is deleted, and it cannot be undone.
 * No money moves: whatever is owed to anyone is sent back outside TikEventz.
 */

type Result = { code: number; body: any };
const refuse = (code: number, errorMessage: string, extra: Record<string, unknown> = {}): Result => ({ code, body: { errorMessage: tr(errorMessage), ...extra } });

const ENTERED = msg("Someone has already entered with one of these tickets, so this payment cannot be reversed");
const DEALT_WITH = msg("Only a confirmed payment can be reversed");

/** The short reference the lists show, which the admin types to say which payment they mean. */
export const shortRef = (refId: string) => refId.slice(0, 8);

export const wasUsed = (ticket: any) => ticket.status === Statuses.consumed || Number(ticket.admitted) > 0;

export interface ReversalRequest {
  reason?: unknown;
  /** The admin ticked that they looked in the merchant records. */
  checked?: unknown;
  reference?: unknown;
  password?: unknown;
}

export async function reversePayment(refId: string, user: AuthUser, request: ReversalRequest): Promise<Result> {
  const payment: any = await paymentModel.findOne({ refId, provider: "merchant" });
  if (!payment) return refuse(404, msg("Unknown payment reference"));
  if (payment.status !== PaymentStatuses.successful) return refuse(409, DEALT_WITH);

  const reason = String(request.reason ?? "").trim().slice(0, 300);
  if (reason.length < 5) return refuse(400, msg("Write why the payment is being reversed"));
  if (request.checked !== true) return refuse(400, msg("Check the merchant records first, and tick that you have"));
  if (String(request.reference ?? "").trim().toLowerCase() !== shortRef(refId).toLowerCase()) {
    return refuse(400, msg("The reference typed is not this payment's"));
  }
  const account: any = await userModel.findById(user._id).select("password salt");
  // Not a 401: that would sign them out for a typing slip.
  if (!account || !validPassword(String(request.password ?? ""), account.password, account.salt)) {
    return refuse(400, msg("Your password is wrong"), { wrongPassword: true });
  }

  const tickets: any[] = await ticketModel.find({ momoRef: refId });
  if (tickets.some(wasUsed)) return refuse(409, ENTERED);

  const reversal = { by: user._id, at: new Date(), reason };
  // Claimed first, so two admins pressing at once reverse it once.
  const claimed: any = await paymentModel.findOneAndUpdate(
    { _id: payment._id, status: PaymentStatuses.successful },
    { $set: { status: PaymentStatuses.reversed, reversal } },
    { returnDocument: "after" }
  );
  if (!claimed) return refuse(409, DEALT_WITH);

  // Only tickets nobody has used, checked in the same step, in case a gate lets someone in right now.
  const marked = await ticketModel.updateMany(
    { momoRef: refId, status: { $in: [Statuses.pending, Statuses.sold] }, admitted: { $not: { $gt: 0 } } },
    { $set: { status: Statuses.reversed } }
  );
  if (marked.modifiedCount !== tickets.length) {
    await ticketModel.updateMany({ momoRef: refId, status: Statuses.reversed }, { $set: { status: Statuses.pending } });
    await paymentModel.updateOne({ _id: payment._id }, { $set: { status: PaymentStatuses.successful }, $unset: { reversal: "" } });
    return refuse(409, ENTERED);
  }

  // The transaction ID may be entered again, correctly this time.
  await paymentModel.updateOne({ _id: payment._id }, { $set: { reserved: false }, $unset: { claimedTransactionId: "" } });
  await putPlacesBack(claimed);
  // A ticket email still waiting to go out would arrive after the news that the ticket is cancelled.
  await emailModel.deleteMany({ tickets: { $in: tickets.map((t) => t._id) }, status: EmailStatuses.queued });
  const told = await tellBuyer(claimed, tickets);

  console.log(`Payment ${refId} reversed by ${user.email || user._id}: ${reason}`);
  return { code: 200, body: { status: PaymentStatuses.reversed, tickets: tickets.length, ...told } };
}

/** A package without a limit counts no places, so there are none to give back. */
async function putPlacesBack(payment: any) {
  const packageId = payment.ticketPackage?._id;
  if (!payment.event || !packageId) return;
  await eventModel.updateOne(
    { _id: payment.event, packages: { $elemMatch: { _id: packageId, capacity: { $type: "number" }, sold: { $gte: payment.quantity } } } },
    { $inc: { "packages.$.sold": -payment.quantity } }
  );
}

/** An SMS to every number the tickets or the payment used, and an email to every address. */
async function tellBuyer(payment: any, tickets: any[]) {
  const event: any = payment.event ? await eventModel.findById(payment.event).select("title") : null;
  const refs = tickets.map(ticketRef);
  const unique = (values: (string | null | undefined)[]) => [...new Set(values.filter(Boolean) as string[])];
  const phones = unique([payment.phone, payment.ticketPhone, ...tickets.map((t) => t.phone)].map((p) => toInternational(p ?? undefined)));
  const emails = unique([payment.buyer?.email, ...tickets.map((t) => t.buyer?.email)].map((e) => validEmail(e)));
  for (const phone of phones) {
    sendMessage(phone, paymentReversedText((payment.language as Language) || languageFor(phone), event?.title, refs), "TIKEVENTZ");
  }
  for (const email of emails) {
    await emailPaymentReversed(email, { eventTitle: event?.title, refs, transactionId: payment.transactionId ?? "" }, phones[0], payment.language);
  }
  return { phones, emails };
}
