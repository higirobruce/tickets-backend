import mongoose from "mongoose";
import { AuthUser } from "../middleware/auth";
import { eventModel } from "../models/events";
import { gateScanModel } from "../models/gateScans";
import { Statuses, ticketModel } from "../models/tickets";
import { userModel } from "../models/users";
import { seesEveryEvent, ticketScope } from "./access";
import { admitPeople, entryOf } from "./entry";
import { ENTRY_OPENS_HOURS, endOf, entryRefusal } from "./eventTiming";
import { formatDateTime } from "./format";
import { currentLocale, tr } from "./i18n";
import { keyFromScan, ticketQuery } from "./ticketCodes";
import { cancelledMessage } from "./cancelTickets";

/**
 * Gates that work without a connection. Before the event a phone downloads the event's tickets (the pack);
 * while offline it admits people on its own and keeps a queue; when it is back online it sends the queue
 * and every admission is applied by the same rules as a scan made online.
 */

export const MAX_SYNC = 500;
const MAX_PEOPLE = 100;
/** A phone's clock may run a little ahead; further than this is taken as wrong and replaced by now. */
const CLOCK_SLACK_MS = 5 * 60 * 1000;
/** A delta starts a little before the last pack, so that a change made while it was being built is not missed. */
const OVERLAP_MS = 5000;

/** What a gate needs to judge a ticket by itself: short names, because an event can have thousands. */
type PackTicket = { c: string; p?: unknown; a: number; e: number; s: "ok" | "used" | "void" };

const stateOf = (status: string): PackTicket["s"] => (status === Statuses.consumed ? "used" : status === Statuses.pending || status === Statuses.sold ? "ok" : "void");

/**
 * The event and its tickets for a gate to keep. With `since` (the `at` of an earlier pack) only tickets
 * that changed after it come back, and `full` is false.
 */
export async function gatePack(eventId: string, since?: Date) {
  const event: any = await eventModel.findById(eventId);
  if (!event) return null;
  const filter: Record<string, unknown> = { event: event._id };
  if (since) filter.updatedAt = { $gte: new Date(since.getTime() - OVERLAP_MS) };
  const at = new Date();
  const rows = await ticketModel.find(filter).select("code number ticketPackage status admitted").lean();
  const tickets: PackTicket[] = rows.map((row: any) => {
    const entry = entryOf(row, event);
    return { c: row.code || String(row.number), p: row.ticketPackage?._id, a: entry.admits, e: entry.entered, s: stateOf(row.status) };
  });
  return {
    at: at.toISOString(),
    full: !since,
    event: {
      _id: event._id,
      title: event.title,
      date: event.date,
      endDate: event.endDate,
      location: event.location,
      status: event.status,
      opensAt: new Date(new Date(event.date).getTime() - ENTRY_OPENS_HOURS * 3600 * 1000).toISOString(),
      endsAt: endOf(event).toISOString(),
      packages: (event.packages || []).map((p: any) => ({ _id: p._id, title: p.title, admits: p.admits })),
    },
    tickets,
  };
}

export type Admission = { sid?: unknown; code?: unknown; people?: unknown; at?: unknown };

/** What was decided about one admission. `entry` is the ticket's count afterwards, for a ticket that admits several. */
export type Verdict = {
  sid: string;
  ok: boolean;
  refusal?: string;
  errorMessage?: string;
  entry?: { admits: number; entered: number; remaining: number };
  /** When the ticket was admitted by someone else first, and by whom. */
  usedAt?: string;
  usedBy?: string;
  replayed?: boolean;
};

const SID = /^[A-Za-z0-9_-]{16,64}$/;

const nameOf = (user: any) => [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.email || undefined;

/** Who let the ticket in, and when: the last person to come in, for a ticket that admits several. */
async function whoUsed(ticket: any) {
  const last = ticket.entries?.length ? ticket.entries[ticket.entries.length - 1] : null;
  const by = last?.by ?? ticket.consumedBy;
  const at: Date | undefined = last?.at ?? ticket.consumedAt ?? undefined;
  const user = by ? await userModel.findById(by).select("firstName lastName email") : null;
  return { usedAt: at?.toISOString(), usedBy: nameOf(user) };
}

/** Whether this person may admit people to this ticket's event. */
async function mayHandle(user: AuthUser, ticket: any) {
  if (seesEveryEvent(user, "scan")) return true;
  return Boolean(await ticketScope(user, ticket.event ? String(ticket.event) : "none"));
}

/** A decision, and what is kept with it. */
type Decision = { verdict: Verdict; ticket?: any; at: Date; people?: number; code?: string };

async function decide(user: AuthUser, eventId: string, item: Admission, sid: string, now: Date): Promise<Decision> {
  const deny = (refusal: string, errorMessage: string, more: Partial<Verdict> = {}): Verdict => ({ sid, ok: false, refusal, errorMessage, ...more });
  const early = (verdict: Verdict): Decision => ({ verdict, at: now });

  const people = item.people === undefined ? 1 : item.people;
  if (!Number.isInteger(people) || (people as number) < 1 || (people as number) > MAX_PEOPLE) return early(deny("count", tr("Enter how many people to admit")));
  const asked = item.at === undefined ? now : new Date(item.at as any);
  if (isNaN(asked.getTime())) return early(deny("count", tr("Check the event's dates")));
  // A phone's clock that runs ahead is taken as now: nobody is admitted in the future.
  const at = asked > now ? now : asked;
  const count = people as number;

  const key = keyFromScan(String(item.code ?? ""));
  const query = ticketQuery(key);
  if (!query) return { verdict: deny("unknown", tr("That code is not a ticket")), at };
  const existing: any = await ticketModel.findOne(query);
  if (!existing) return { verdict: deny("unknown", tr("Ticket not found")), at, code: key };
  const kept = (verdict: Verdict): Decision => ({ verdict, ticket: existing, at, people: count, code: key });
  if (!(await mayHandle(user, existing))) return kept(deny("other-event", tr("This ticket is not for one of your events")));
  if (String(existing.event) !== eventId) {
    const [there, here] = await Promise.all([eventModel.findById(existing.event).select("title"), eventModel.findById(eventId).select("title")]);
    return kept(deny("other-event", tr("This ticket is for {there}, not {here}", { there: there?.title || tr("another event"), here: here?.title || tr("this event") })));
  }

  if (existing.status === Statuses.reversed) return kept(deny("reversed", cancelledMessage(existing)));

  const event: any = await eventModel.findById(eventId);
  const entry = entryOf(existing, event);
  const used = existing.status === Statuses.consumed;
  // The gate is judged by the time of the scan, not by the time it reached us.
  if (!used) {
    const closed = entryRefusal(event, at);
    if (closed) return kept(deny(closed.refusal, closed.errorMessage));
  }

  const already = async () => {
    const fresh: any = (await ticketModel.findById(existing._id)) || existing;
    const when = fresh.consumedAt ?? fresh.updatedAt;
    const message = when ? tr("Ticket already admitted at {when}", { when: formatDateTime(when, currentLocale()) }) : tr("Ticket already admitted at an earlier scan");
    return kept(deny("used", message, { entry: entryOf(fresh, event), ...(await whoUsed(fresh)) }));
  };

  if (entry.admits > 1 && !used) {
    if (count > entry.remaining) {
      return kept(deny("too-many", tr("Only {left} left on this ticket", { left: entry.remaining }), { entry, ...(entry.entered ? await whoUsed(existing) : {}) }));
    }
    const counted = await admitPeople(existing, entry.admits, count, user._id, at);
    return counted ? kept({ sid, ok: true, entry: entryOf(counted, event) }) : already();
  }
  // A ticket for one person lets in one.
  if (count !== 1) return kept(deny("too-many", tr("Only {left} left on this ticket", { left: used ? 0 : 1 }), { entry }));

  const ticket = await ticketModel.findOneAndUpdate(
    { _id: existing._id, status: { $in: [Statuses.pending, Statuses.sold] } },
    { $set: { status: Statuses.consumed, consumedBy: user._id, consumedAt: at } },
    { new: true }
  );
  return ticket ? kept({ sid, ok: true }) : already();
}

/**
 * Applies a gate's queue in order. Each admission is decided once: one that was already sent gets the answer
 * it got then, so a phone that lost the reply can send the whole queue again.
 */
export async function syncAdmissions(user: AuthUser, eventId: string, items: Admission[]): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  const eventObject = new mongoose.Types.ObjectId(eventId);
  for (const item of items) {
    const sid = typeof item?.sid === "string" ? item.sid : "";
    if (!SID.test(sid)) {
      verdicts.push({ sid, ok: false, refusal: "count", errorMessage: tr("That code is not a ticket") });
      continue;
    }
    const before = await gateScanModel.findOne({ sid });
    if (before) {
      // Another person's id is none of this person's business; it reads as new to them.
      if (String(before.by) === user._id) {
        verdicts.push({ ...(before.result as Verdict), sid, replayed: true });
        continue;
      }
      verdicts.push({ sid, ok: false, refusal: "count", errorMessage: tr("That code is not a ticket") });
      continue;
    }
    const now = new Date();
    const { verdict, ticket, at, people, code } = await decide(user, eventId, item, sid, now);
    try {
      await gateScanModel.create({ sid, event: eventObject, ticket: ticket?._id, by: new mongoose.Types.ObjectId(user._id), code, people, at, result: verdict });
    } catch (err: any) {
      // Two sends of the same id raced: the other one decided it first.
      if (err?.code === 11000) {
        const winner = await gateScanModel.findOne({ sid });
        if (winner) {
          verdicts.push({ ...(winner.result as Verdict), sid, replayed: true });
          continue;
        }
      }
      throw err;
    }
    verdicts.push(verdict);
  }
  return verdicts;
}
