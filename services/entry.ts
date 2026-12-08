import mongoose from "mongoose";
import { ticketModel } from "../models/tickets";
import { Statuses } from "../models/shared";
import { msg, tr } from "./i18n";

/**
 * Tickets that let in more than one person (a table, a family). The package says how many people one ticket
 * admits, and unset means one, so every ticket and package from before this behaves exactly as it did.
 * A ticket is used up (status "consumed") only when its last person has come in, which keeps every count of
 * used tickets, and the public "is it used?" answer, meaning what they meant.
 */
export const MAX_ADMITS = 100;

const isGroup = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 1;

/**
 * How many people the ticket admits: what its package admits now, so tickets sold before the number was set
 * count too; else what the package admitted when the ticket was sold; else one.
 */
export function admitsOf(ticket: any, event: any): number {
  const id = ticket?.ticketPackage?._id && String(ticket.ticketPackage._id);
  const live = id ? (event?.packages || []).find((p: any) => String(p._id) === id) : undefined;
  const n = live ? live.admits : ticket?.ticketPackage?.admits;
  return isGroup(n) ? n : 1;
}

export interface Entry {
  admits: number;
  entered: number;
  remaining: number;
}

/** How many have come in on a ticket, and how many can still. A used ticket counts as all of them in. */
export function entryOf(ticket: any, event: any): Entry {
  const admits = admitsOf(ticket, event);
  const entered = ticket.status === Statuses.consumed ? admits : Math.min(Number(ticket.admitted) || 0, admits);
  return { admits, entered, remaining: admits - entered };
}

export const hasGroups = (event: any) => (event?.packages || []).some((p: any) => isGroup(p.admits));

/**
 * Lets `people` in on a ticket that admits several. The check against what is left and the count happen in
 * one step, so two gates scanning at once cannot let in more than the ticket admits. Null when it was
 * already used up, or when fewer than `people` were left. `at` is when they came in, which a gate that
 * was offline reports later.
 */
export async function admitPeople(ticket: any, admits: number, people: number, by: string, at: Date = new Date()) {
  const who = new mongoose.Types.ObjectId(by);
  const counted = await ticketModel.findOneAndUpdate(
    {
      _id: ticket._id,
      status: { $in: [Statuses.pending, Statuses.sold] },
      $expr: { $lte: [{ $add: [{ $ifNull: ["$admitted", 0] }, people] }, admits] },
    },
    { $inc: { admitted: people }, $push: { entries: { at, by: who, count: people } } },
    { new: true }
  );
  if (!counted) return null;
  if ((counted.admitted ?? 0) >= admits) {
    await ticketModel.updateOne(
      { _id: ticket._id, status: { $in: [Statuses.pending, Statuses.sold] } },
      { $set: { status: Statuses.consumed, consumedBy: who, consumedAt: at } }
    );
  }
  return ticketModel.findById(ticket._id);
}

/**
 * The gate's figures in people, for an event with tickets that admit several: how many have come in, out of
 * how many the tickets admit in all.
 */
export async function peopleCount(scope: any, event: any) {
  const rows: { _id: unknown; tickets: number; used: number; partial: number }[] = await ticketModel.aggregate([
    { $match: scope },
    {
      $group: {
        _id: "$ticketPackage._id",
        tickets: { $sum: 1 },
        used: { $sum: { $cond: [{ $eq: ["$status", Statuses.consumed] }, 1, 0] } },
        partial: { $sum: { $cond: [{ $eq: ["$status", Statuses.consumed] }, 0, { $ifNull: ["$admitted", 0] }] } },
      },
    },
  ]);
  let seats = 0;
  let entered = 0;
  for (const row of rows) {
    const admits = admitsOf({ ticketPackage: { _id: row._id } }, event);
    seats += row.tickets * admits;
    entered += row.used * admits + Math.min(row.partial, (row.tickets - row.used) * admits);
  }
  return { seats, entered };
}

const LOWER_THAN_ENTERED = msg("\"{title}\" has tickets with more people already admitted than that");

/** An error when a package would admit fewer people than some ticket of it has already let in. */
export async function admitsBelowEntered(eventId: any, packages: any[]) {
  for (const pkg of packages) {
    if (!pkg._id) continue;
    const admits = isGroup(pkg.admits) ? pkg.admits : 1;
    if (await ticketModel.exists({ event: eventId, "ticketPackage._id": pkg._id, admitted: { $gt: admits } })) {
      return tr(LOWER_THAN_ENTERED, { title: pkg.title });
    }
  }
  return null;
}
