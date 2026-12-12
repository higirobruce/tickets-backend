import mongoose from "mongoose";
import { AuthUser } from "../middleware/auth";
import { emailModel, EmailStatuses } from "../models/emails";
import { eventModel } from "../models/events";
import { Statuses, ticketModel } from "../models/tickets";
import { emailTicketsCancelled, validEmail } from "./email";
import { msg, tr } from "./i18n";
import sendMessage from "./sms";
import { languageFor } from "./sms/routes";
import { ticketsCancelledText } from "./sms/templates";
import { ticketRef } from "./ticketCodes";
import { toInternational } from "./tickets";

/**
 * Taking back complimentary tickets issued by mistake. Only free tickets nobody has used. They stop working
 * and stop counting, the places go back on sale and the people who held them are told. Nothing is deleted,
 * and it cannot be undone: a correct ticket is issued instead. No money is involved.
 */

type Result = { code: number; body: any };
const refuse = (code: number, errorMessage: string, extra: Record<string, number> = {}): Result => ({ code, body: { errorMessage: tr(errorMessage, extra) } });

export const MAX_CANCELLED_AT_ONCE = 200;

const ONE = msg("Only complimentary tickets that are not used can be cancelled, and {count} of those chosen is not. Choose again.");
const MANY = msg("Only complimentary tickets that are not used can be cancelled, and {count} of those chosen are not. Choose again.");

/** What a gate or a link says about a cancelled ticket: a paid one had its payment reversed, a free one was cancelled. */
export const cancelledMessage = (ticket: any) =>
  ticket?.complimentary ? tr("This ticket was cancelled") : tr("This ticket was cancelled: its payment was reversed");

/** The tickets that can still be cancelled: free, and not used. */
const CANCELLABLE = { complimentary: true, status: { $in: [Statuses.pending, Statuses.sold] }, admitted: { $not: { $gt: 0 } } };

export async function cancelComplimentary(eventId: any, user: AuthUser, body: { ids?: unknown; reason?: unknown }): Promise<Result> {
  const asked: unknown[] = Array.isArray(body?.ids) ? body.ids : [];
  const ids = [...new Set(asked.map(String))];
  if (!ids.length) return refuse(400, msg("Choose the tickets to cancel"));
  if (ids.length > MAX_CANCELLED_AT_ONCE) return refuse(400, msg("Cancel up to {max} tickets at a time"), { max: MAX_CANCELLED_AT_ONCE });
  const reason = String(body?.reason ?? "").trim().slice(0, 300);
  if (reason.length < 5) return refuse(400, msg("Write why the tickets are being cancelled"));

  const valid = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
  const found: any[] = await ticketModel.find({ _id: { $in: valid }, event: eventId, ...CANCELLABLE });
  const refused = ids.length - found.length;
  if (refused) return refuse(400, refused === 1 ? ONE : MANY, { count: refused });

  // Checked again in the same step, in case a gate lets someone in right now: those are simply left alone.
  const cancellation = { by: user._id, at: new Date(), reason };
  await ticketModel.updateMany({ _id: { $in: found.map((t) => t._id) }, ...CANCELLABLE }, { $set: { status: Statuses.reversed, cancellation } });
  const done: any[] = await ticketModel.find({ _id: { $in: found.map((t) => t._id) }, status: Statuses.reversed, "cancellation.at": cancellation.at });
  if (!done.length) return refuse(409, msg("Only complimentary tickets that are not used can be cancelled, and {count} of those chosen is not. Choose again."), { count: found.length });

  await putPlacesBack(eventId, done);
  // A ticket email still waiting to go out would arrive after the news that the ticket is cancelled.
  await emailModel.deleteMany({ tickets: { $in: done.map((t) => t._id) }, status: EmailStatuses.queued });
  const told = await tellHolders(eventId, done);

  console.log(`${done.length} complimentary ticket(s) cancelled by ${user.email || user._id}: ${reason}`);
  return { code: 200, body: { cancelled: done.length, left: found.length - done.length, ...told } };
}

/** A package without a limit counts no places, so there are none to give back. */
async function putPlacesBack(eventId: any, tickets: any[]) {
  const perPackage = new Map<string, number>();
  for (const t of tickets) {
    const id = t.ticketPackage?._id && String(t.ticketPackage._id);
    if (id) perPackage.set(id, (perPackage.get(id) || 0) + 1);
  }
  for (const [packageId, count] of perPackage) {
    await eventModel.updateOne(
      { _id: eventId, packages: { $elemMatch: { _id: packageId, capacity: { $type: "number" }, sold: { $gte: count } } } },
      { $inc: { "packages.$.sold": -count } }
    );
  }
}

/** An SMS to each number and an email to each address the tickets were given to, listing the tickets that person held. */
async function tellHolders(eventId: any, tickets: any[]) {
  const event: any = await eventModel.findById(eventId).select("title");
  const byPhone = new Map<string, string[]>();
  const byEmail = new Map<string, { refs: string[]; phone?: string }>();
  for (const t of tickets) {
    const ref = ticketRef(t);
    const phone = toInternational(t.phone ?? undefined);
    const email = validEmail(t.buyer?.email);
    if (phone) byPhone.set(phone, [...(byPhone.get(phone) || []), ref]);
    if (email) {
      const held = byEmail.get(email) || { refs: [], phone: phone || undefined };
      held.refs.push(ref);
      byEmail.set(email, held);
    }
  }
  for (const [phone, refs] of byPhone) sendMessage(phone, ticketsCancelledText(languageFor(phone), event?.title, refs), "TIKEVENTZ");
  for (const [email, held] of byEmail) await emailTicketsCancelled(email, { eventTitle: event?.title, refs: held.refs }, held.phone);
  return { phones: byPhone.size, emails: byEmail.size };
}
