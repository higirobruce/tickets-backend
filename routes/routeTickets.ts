import { Router, Request, Response } from "express";
import mongoose from "mongoose";
import { LIVE_TICKETS, ticketModel } from "../models/tickets";
import { Statuses } from "../models/events";
import { findTicket, getAllTickets } from "../controllers/controllerTickets";
import { allow, allowOwn, ensureUserAuthorized, requireRole, AuthUser } from "../middleware/auth";
import { gateTicketMisses, publicTicketMisses } from "../middleware/ticketLimits";
import { webUrl } from "../services/tickets";
import { seesEveryEvent, ticketScope } from "../services/access";
import { eventModel } from "../models/events";
import { publicEvent } from "../services/events";
import { paidAmount, paidCurrency } from "../services/reporting";
import { formatDateTime } from "../services/format";
import { keyFromScan, ticketKey, ticketQuery } from "../services/ticketCodes";
import { ownerIsActive } from "../services/accounts";
import { currentLocale, failureText, msg, tr } from "../services/i18n";
import { entryRefusal } from "../services/eventTiming";
import { admitPeople, entryOf, hasGroups, peopleCount } from "../services/entry";
import { gatePack, MAX_SYNC, syncAdmissions } from "../services/gate";
import { cancelledMessage } from "../services/cancelTickets";

let router = Router();

function ticketPage(ticket: any, showOnly: boolean) {
  const base = `${webUrl()}/tickets/${ticketKey(ticket)}`;
  return showOnly ? `${base}?showOnly=1` : base;
}

/**
 * What anyone holding a ticket's code may see: nothing about the buyer or the payment. The event's name,
 * date and place come along, so the ticket still reads properly when its event is no longer listed.
 */
async function publicTicket(ticket: any) {
  const { title, price, currency } = ticket.ticketPackage || {};
  const event: any = ticket.event ? await eventModel.findById(ticket.event) : null;
  const listed = event && event.published !== false && (await ownerIsActive(event.owner));
  return {
    ...(ticket.code ? { code: ticket.code } : { number: ticket.number }),
    qrCode: ticket.qrCode,
    status: ticket.status,
    ticketPackage: { title, price, currency },
    event: ticket.event,
    about: event ? { title: event.title, date: event.date, location: event.location, slug: listed ? event.slug : undefined } : undefined,
    updatedAt: ticket.updatedAt,
    // Only a ticket that admits several people says how many have come in.
    ...(({ admits, entered }) => (admits > 1 ? { admits, entered } : {}))(entryOf(ticket, event)),
  };
}

const NOT_ASSIGNED = msg("You are not assigned to this event");

/** Selling agents have no business with the gate or with ticket lists. */
const gateRoles = allowOwn(["scan"], "organiser", "staff");
/** Whole ticket lists and money by package: no screen of a platform user asks for them. */
const listRoles = requireRole("admin", "organiser", "staff");

/** Admins handle every ticket; organisers their own events'; gate staff the events assigned to them. */
async function mayHandle(user: AuthUser, ticket: any) {
  if (seesEveryEvent(user, "scan")) return true;
  return Boolean(await ticketScope(user, ticket.event ? String(ticket.event) : "none"));
}

/**
 * Why an unused ticket cannot be admitted now. A used one is left to be reported as used, which is what
 * the gate needs to know about it.
 */
function entryClosed(ticket: any, event: any) {
  return event && ticket.status !== Statuses.consumed ? entryRefusal(event) : null;
}

function sendError(res: Response, err: unknown, status = 500) {
  res.status(status).send({ errorMessage: failureText(err) });
}

router.get("/", ensureUserAuthorized, listRoles, async (req, res) => {
  try {
    const event = typeof req.query.event === "string" ? req.query.event : undefined;
    const scope = await ticketScope(req.user!, event);
    if (!scope) return res.status(403).send({ errorMessage: tr("You do not manage this event") });
    res.send(await getAllTickets(scope));
  } catch (err) {
    sendError(res, err);
  }
});

/** The SMS link and the QR code land here and move on to the website's ticket page. */
const openOnWebsite = (showOnly: (req: Request) => boolean) => async (req: Request, res: Response) => {
  const ticket = await findTicket(String(req.params.key));
  if (ticket) res.redirect(ticketPage(ticket, showOnly(req)));
  else res.status(404).send({ errorMessage: tr("Ticket not found") });
};
router.get("/show/:key", publicTicketMisses, openOnWebsite(() => true));
router.get("/validate/:key", publicTicketMisses, openOnWebsite((req) => Boolean(req.query.showOnly)));

const consume = async (req: Request, res: Response) => {
  const existing = await findTicket(String(req.params.key));
  if (!existing) return res.status(404).send({ errorMessage: tr("Ticket not found") });
  if (!(await mayHandle(req.user!, existing))) {
    return res.status(403).send({ errorMessage: tr("This ticket is not for one of your events") });
  }
  if (existing.status === Statuses.reversed) return res.status(409).send({ errorMessage: cancelledMessage(existing), refusal: "reversed" });
  const event = existing.event ? await eventModel.findById(existing.event) : null;
  const closed = entryClosed(existing, event);
  if (closed) return res.status(409).send(closed);
  const { admits } = entryOf(existing, event);
  if (admits > 1 && existing.status !== Statuses.consumed) {
    const counted = await admitPeople(existing, admits, 1, req.user!._id);
    return counted ? res.send(counted) : res.status(409).send({ errorMessage: tr("Ticket already admitted") });
  }
  const ticket = await ticketModel.findOneAndUpdate(
    { _id: existing._id, status: { $in: [Statuses.pending, Statuses.sold] } },
    { $set: { status: Statuses.consumed, consumedBy: req.user!._id, consumedAt: new Date() } },
    { new: true }
  );
  if (ticket) res.send(ticket);
  else res.status(409).send({ errorMessage: tr("Ticket already admitted") });
};
router.get("/consume/:key", ensureUserAuthorized, gateRoles, gateTicketMisses, consume);
router.post("/consume/:key", ensureUserAuthorized, gateRoles, gateTicketMisses, consume);

/**
 * Gate scanning. GET looks a ticket up; POST admits it. Both answer with the ticket and its event.
 * With `?event=` the scanner says which event this gate is for, and a ticket for any other is refused.
 */
const scan = (admit: boolean) => async (req: Request, res: Response) => {
  const key = keyFromScan(String(req.params.code));
  if (!ticketQuery(key)) return res.status(400).send({ errorMessage: tr("That code is not a ticket"), refusal: "unknown" });
  const chosen = typeof req.query.event === "string" ? req.query.event : undefined;
  // The gate's event must be one the caller works on, whatever ticket is scanned.
  if (chosen && !(await ticketScope(req.user!, chosen, "scan"))) return res.status(403).send({ errorMessage: tr(NOT_ASSIGNED), refusal: "not-assigned" });
  const existing = await findTicket(key);
  if (!existing) return res.status(404).send({ errorMessage: tr("Ticket not found"), refusal: "unknown" });
  const mine = await mayHandle(req.user!, existing);
  if (!mine) return res.status(403).send({ errorMessage: tr("This ticket is not for one of your events"), refusal: "other-event" });
  if (chosen && String(existing.event) !== chosen) {
    // Another of their events can be named; they work on both.
    const [there, here] = await Promise.all([eventModel.findById(existing.event).select("title"), eventModel.findById(chosen).select("title")]);
    return res.status(403).send({ errorMessage: tr("This ticket is for {there}, not {here}", { there: there?.title || tr("another event"), here: here?.title || tr("this event") }), refusal: "other-event" });
  }
  const found = existing.event ? await eventModel.findById(existing.event) : null;
  const event = existing.event ? publicEvent(found) : null;
  const entry = entryOf(existing, found);
  const group = entry.admits > 1;
  // Said whether the gate is looking or admitting.
  if (existing.status === Statuses.reversed) return res.status(409).send({ errorMessage: cancelledMessage(existing), refusal: "reversed", ticket: existing, event, admitted: false });
  if (!admit) return res.send({ ticket: existing, event, admitted: false, ...(group && { entry }) });
  const closed = entryClosed(existing, found);
  if (closed) return res.status(409).send({ ...closed, ticket: existing, event, admitted: false });

  // A ticket that admits several people: the scanner says how many come in now. Asked for without a number
  // (`ask`), it is told what is left and lets the gate choose. An older scanner sends neither and lets one in.
  if (group && existing.status !== Statuses.consumed) {
    if (req.body?.people === undefined && req.body?.ask === true) return res.send({ ticket: existing, event, admitted: false, choose: true, entry });
    const people = req.body?.people === undefined ? 1 : req.body.people;
    if (!Number.isInteger(people) || people < 1) return res.status(400).send({ errorMessage: tr("Enter how many people to admit"), refusal: "count", ticket: existing, event, entry });
    if (people > entry.remaining) {
      return res.status(409).send({ errorMessage: tr("Only {left} left on this ticket", { left: entry.remaining }), refusal: "too-many", ticket: existing, event, entry });
    }
    const counted = await admitPeople(existing, entry.admits, people, req.user!._id);
    if (!counted) {
      const now = await ticketModel.findById(existing._id);
      return res.status(409).send({ errorMessage: tr("Ticket already admitted"), refusal: "used", ticket: now, event, entry: now ? entryOf(now, found) : entry, admitted: false });
    }
    return res.send({ ticket: counted, event, admitted: true, people, entry: entryOf(counted, found) });
  }

  const ticket = await ticketModel.findOneAndUpdate(
    { _id: existing._id, status: { $in: [Statuses.pending, Statuses.sold] } },
    { $set: { status: Statuses.consumed, consumedBy: req.user!._id, consumedAt: new Date() } },
    { new: true }
  );
  if (!ticket) {
    const admittedAt = formatDateTime(existing.updatedAt, currentLocale());
    return res.status(409).send({
      errorMessage: admittedAt ? tr("Ticket already admitted at {when}", { when: admittedAt }) : tr("Ticket already admitted at an earlier scan"),
      refusal: "used",
      ticket: existing,
      event,
      admitted: false,
    });
  }
  res.send({ ticket, event, admitted: true });
};
router.get("/scan/:code", ensureUserAuthorized, gateRoles, gateTicketMisses, scan(false));
router.post("/scan/:code", ensureUserAuthorized, gateRoles, gateTicketMisses, scan(true));

/** How many of an event's tickets have been admitted, for the gate's counter. */
router.get("/count", ensureUserAuthorized, gateRoles, async (req, res) => {
  const event = typeof req.query.event === "string" ? req.query.event : undefined;
  const scope = event ? await ticketScope(req.user!, event, "scan") : null;
  if (!scope) return res.status(403).send({ errorMessage: tr(NOT_ASSIGNED) });
  const live = { ...scope, ...LIVE_TICKETS };
  const [total, admitted] = await Promise.all([ticketModel.countDocuments(live), ticketModel.countDocuments({ ...scope, status: Statuses.consumed })]);
  // For an event with tickets that admit several people the gate counts people too; otherwise it is as it always was.
  const found = await eventModel.findById(event).select("packages");
  res.send({ admitted, total, ...(hasGroups(found) && (await peopleCount(live, found))) });
});

/**
 * For a gate that may lose its connection: the event and its tickets to keep on the phone. `since` is the `at`
 * of an earlier pack, and only what changed after it comes back.
 */
router.get("/gate-pack", ensureUserAuthorized, gateRoles, async (req, res) => {
  const event = typeof req.query.event === "string" ? req.query.event : undefined;
  if (!event || !(await ticketScope(req.user!, event, "scan"))) return res.status(403).send({ errorMessage: tr(NOT_ASSIGNED) });
  const since = typeof req.query.since === "string" && req.query.since ? new Date(req.query.since) : undefined;
  if (since && isNaN(since.getTime())) return res.status(400).send({ errorMessage: tr("Check the event's dates") });
  const pack = await gatePack(event, since);
  if (!pack) return res.status(404).send({ errorMessage: tr("Event not found") });
  res.send(pack);
});

const SEND_FEWER = msg("Send between 1 and {max} admissions at a time");

/** The admissions a gate made while it was offline. Each is decided by the rules of a scan, and only once. */
router.post("/gate-sync", ensureUserAuthorized, gateRoles, async (req, res) => {
  const event = typeof req.body?.event === "string" ? req.body.event : undefined;
  if (!event || !(await ticketScope(req.user!, event, "scan"))) return res.status(403).send({ errorMessage: tr(NOT_ASSIGNED) });
  const items = req.body?.admissions;
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_SYNC) return res.status(400).send({ errorMessage: tr(SEND_FEWER, { max: MAX_SYNC }) });
  res.send({ results: await syncAdmissions(req.user!, event, items), at: new Date().toISOString() });
});

router.get("/summary", ensureUserAuthorized, listRoles, async (req, res) => {
  try {
    const event = typeof req.query.event === "string" ? req.query.event : undefined;
    const from = typeof req.query.from === "string" ? new Date(req.query.from) : undefined;
    const scope = await ticketScope(req.user!, event);
    if (!scope) return res.status(403).send({ errorMessage: tr("You do not manage this event") });
    res.send(await getTicketsSummary({ scope, from }));
  } catch (err) {
    sendError(res, err);
  }
});

/** A code (or an older ticket's number) opens the public view. */
router.get("/:key", publicTicketMisses, async (req, res) => {
  const ticket = await findTicket(String(req.params.key));
  if (ticket) res.send(await publicTicket(ticket));
  else res.status(404).send({ errorMessage: tr("Ticket not found") });
});

export default router;

/** Paid tickets per package and currency; amounts in different currencies are never added together. */
export async function getTicketsSummary(filter: { scope?: any; from?: Date } = {}) {
  const match: any = { $or: [{ payment: { $ne: null } }, { momoPayload: { $ne: null } }], ...LIVE_TICKETS, ...(filter.scope || {}) };
  if (filter.from && !isNaN(filter.from.getTime())) match.createdAt = { $gte: filter.from };

  return ticketModel.aggregate([
    { $match: match },
    { $group: { _id: { title: "$ticketPackage.title", currency: paidCurrency }, count: { $count: {} }, total: { $sum: paidAmount } } },
    { $project: { _id: 0, title: "$_id.title", currency: "$_id.currency", count: 1, total: 1 } },
    { $sort: { title: -1, currency: 1 } },
  ]);
}
