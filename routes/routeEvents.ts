import { Router, Request, Response } from "express";
import mongoose from "mongoose";
import { allowOwn, ensureUserAuthorized } from "../middleware/auth";
import { can } from "../services/rights";
import { createEvent, findEvent, getAllEvents } from "../controllers/controllerEvents";
import { eventModel } from "../models/events";
import { ownerOf, seesEveryEvent, workableEventIds } from "../services/access";
import { loadManagedEvent } from "../services/managedEvent";
import eventBadges from "./routeEventBadges";
import { PRINTABLE, eventDashboard, eventTickets, printableIds, scannedByPackage, withScanned } from "../services/dashboard";
import { dashboardFor, showsMoney, withoutAmounts } from "../services/redact";
import { MAX_PRINT_TICKETS, renderTicketSheets, ticketArt } from "../services/ticketSheet";
import { mergePackages, newPackages, publicEvent } from "../services/events";
import { admitsBelowEntered, entryOf, hasGroups } from "../services/entry";
import { issueTickets, phoneFromPayload, ticketLink, ticketSms, toInternational } from "../services/tickets";
import { languageFor, routeFor, phoneCountries } from "../services/sms/routes";
import { smsSize } from "../services/sms/templates";
import { ticketQuery, ticketRef } from "../services/ticketCodes";
import { findTicket } from "../controllers/controllerTickets";
import { publicCheckMisses } from "../middleware/ticketLimits";
import { Statuses } from "../models/shared";
import { onlinePayments, sellingPoints } from "../services/selling";
import { inactiveOwners, ownerIsActive } from "../services/accounts";
import { dateChanges, endOf, eventState, newDatesProblem } from "../services/eventTiming";
import { countNewLimits, holdSeats, reserveCapacity } from "../services/payments";
import { LIVE_TICKETS, ticketModel } from "../models/tickets";
import sendMessage from "../services/sms";
import { reportsConfigured, ticketDelivery } from "../services/smsReports";
import { EMAIL_NEEDED, MAX_EMAIL_RESENDS, emailConfigured, emailTickets, ticketEmailInfo, validEmail } from "../services/email";
import { formatStamp } from "../services/format";
import { csvFile } from "../services/csv";
import { failureText, msg, tr } from "../services/i18n";
import { cancelComplimentary, cancelledMessage } from "../services/cancelTickets";

let router = Router();

// Dates are handled apart (services/eventTiming), and `status` only changes through its own route.
const EDITABLE = ["imageUrl", "title", "artist", "location", "description", "packages", "published"] as const;
/** The two things only a person can say about an event, and taking them back. */
const ACTIONS: Record<string, string> = { postpone: "postponed", cancel: "cancelled", resume: "scheduled" };
const BROADCAST_MAX = 320;

/** Marks events whose organiser is not active, for the admin screens: the public no longer sees them. */
const marked = (event: any, hidden: Set<string>) => {
  const plain = publicEvent(event);
  return hidden.has(String(event.owner)) ? { ...plain, offSale: true } : plain;
};

router.get("/", async (req, res) => {
  const hidden = await inactiveOwners();
  res.send((await getAllEvents()).filter((e: any) => e.published !== false && !hidden.has(String(e.owner))).map(publicEvent));
});

/**
 * Events the caller manages: their own for organisers, everything for admins and for platform users whose
 * screens list events. Packages carry `scanned`.
 */
router.get("/mine", ensureUserAuthorized, allowOwn(["events.view", "team.view", "payments.view"], "organiser", "staff", "agent"), async (req, res) => {
  const filter = seesEveryEvent(req.user!, "events.view", "team.view", "payments.view") ? {} : { owner: ownerOf(req.user!) };
  const [events, hidden] = await Promise.all([eventModel.find(filter).sort({ date: -1 }), inactiveOwners()]);
  // Each package also says how many of its tickets were scanned at the gate.
  const scanned = await scannedByPackage(events.map((e) => e._id));
  res.send(events.map((event) => withScanned(marked(event, hidden), scanned)));
});

/** The events the caller works on: for gate staff and agents, the ones assigned to them. */
router.get("/assigned", ensureUserAuthorized, allowOwn(["scan", "desk"], "organiser", "staff", "agent"), async (req, res) => {
  const filter = seesEveryEvent(req.user!, "scan", "desk") ? {} : { _id: { $in: await workableEventIds(req.user!) } };
  const [events, hidden] = await Promise.all([eventModel.find(filter).sort({ date: 1 }), inactiveOwners()]);
  res.send(events.map((event) => marked(event, hidden)));
});

// Staff badges: /events/:id/badges, /badge-setup and /badge-zones
router.use("/:id", eventBadges);

router.get("/:id", async (req, res) => {
  try {
    const event = await findEvent(String(req.params.id));
    if (event && event.published !== false && (await ownerIsActive(event.owner))) res.send(publicEvent(event));
    else res.status(404).send({ errorMessage: tr("Event not found") });
  } catch (err) {
    res.status(400).send({ errorMessage: failureText(err) });
  }
});

/**
 * "Is this ticket real?", asked by anyone on the event's public page. It says only whether the code is a
 * ticket of this event and whether it was used: nothing about the buyer or the payment, and never the QR
 * code or a way to the ticket. Looking does not use the ticket. The code travels in the body, so it stays
 * out of access logs.
 */
router.post("/:id/check", publicCheckMisses, async (req, res) => {
  try {
    const event: any = await findEvent(String(req.params.id));
    if (!event || event.published === false || !(await ownerIsActive(event.owner))) {
      return res.status(404).send({ errorMessage: tr("Event not found") });
    }
    const ticket: any = await findTicket(String(req.body?.code ?? ""));
    const used = ticket?.status === Statuses.consumed;
    const unused = ticket?.status === Statuses.pending || ticket?.status === Statuses.sold;
    if (ticket?.status === Statuses.reversed && String(ticket.event) === String(event._id)) {
      return res.send({ result: "reversed", ticket: ticketRef(ticket), package: ticket.ticketPackage?.title });
    }
    // A ticket of another event is as wrong here as no ticket at all, and is not told apart.
    if (!ticket || String(ticket.event) !== String(event._id) || !(used || unused)) {
      res.locals.miss = true;
      return res.send({ result: "invalid" });
    }
    const { admits, entered } = entryOf(ticket, event);
    res.send({
      result: used ? "used" : "unused",
      ticket: ticketRef(ticket),
      package: ticket.ticketPackage?.title,
      ...(used && ticket.consumedAt && { usedAt: ticket.consumedAt }),
      // Only tickets that admit several people say how many have come in.
      ...(admits > 1 && { admits, entered }),
    });
  } catch (err) {
    res.status(500).send({ errorMessage: tr("The ticket could not be checked. Try again") });
  }
});

/** Where to buy a ticket for this event while there is no online payment: the agents who sell it. */
router.get("/:id/sellers", async (req, res) => {
  try {
    const event: any = await findEvent(String(req.params.id));
    if (!event || event.published === false || !(await ownerIsActive(event.owner))) {
      return res.status(404).send({ errorMessage: tr("Event not found") });
    }
    const online = onlinePayments();
    // Agents' names and numbers are given out only while buyers need them.
    res.send({ online, points: online ? [] : await sellingPoints(event) });
  } catch (err) {
    res.status(500).send({ errorMessage: tr("The agents could not be listed. Try again") });
  }
});

router.get("/:id/dashboard", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "events.view");
  if (!event) return;
  try {
    res.send({ event: marked(event, await inactiveOwners()), ...dashboardFor(req.user!, await eventDashboard(event._id, event)) });
  } catch (err) {
    res.status(500).send({ errorMessage: failureText(err) });
  }
});

/** Free tickets issued by the organiser (guests, press, sponsors). They count against capacity, never as revenue. */
router.post("/:id/complimentary", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "complimentary");
  if (!event) return;
  const { packageId, quantity, phone, note, email, name } = req.body || {};
  const pkg: any = (event.packages as any[]).find((p) => String(p._id) === String(packageId));
  if (!pkg) return res.status(400).send({ errorMessage: tr("Choose a package of this event") });
  const address = validEmail(email);
  if (!address) return res.status(400).send({ errorMessage: tr(EMAIL_NEEDED) });
  const qty = Math.max(1, Math.min(50, Math.floor(Number(quantity) || 1)));
  const reservation = await reserveCapacity(event._id, pkg._id, qty);
  if (!reservation.ok) {
    return res.status(409).send({ errorMessage: tr("Only {count} left for {title}", { count: reservation.remaining, title: pkg.title }), remaining: reservation.remaining });
  }
  try {
    const tickets = await issueTickets({
      quantity: qty,
      ticketPackage: pkg.toObject ? pkg.toObject() : pkg,
      event: event._id,
      phone,
      buyer: { name, email: address },
      complimentary: true,
      note,
    });
    res.status(201).send(tickets);
  } catch (err) {
    res.status(500).send({ errorMessage: failureText(err) });
  }
});

/** The organiser's ticket list: a page at a time, with search and a status filter. */
router.get("/:id/tickets", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "attendees.view");
  if (!event) return;
  try {
    const found = await eventTickets(event._id, req.query);
    res.send(showsMoney(req.user!) ? found : { ...found, tickets: found.tickets.map(withoutAmounts) });
  } catch (err) {
    res.status(500).send({ errorMessage: failureText(err) });
  }
});

/** Every printable ticket the search and filter leave, for "select all". */
router.get("/:id/tickets/printable", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "complimentary");
  if (!event) return;
  try {
    res.send({ ids: await printableIds(event._id, req.query) });
  } catch (err) {
    res.status(500).send({ errorMessage: failureText(err) });
  }
});

/** Takes back complimentary tickets issued by mistake. Paid tickets are reversed with their payment, never here. */
router.post("/:id/tickets/cancel", ensureUserAuthorized, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "complimentary");
  if (!event) return;
  try {
    const result = await cancelComplimentary(event._id, req.user!, req.body || {});
    res.status(result.code).send(result.body);
  } catch (err) {
    console.error("Cancelling tickets failed:", err);
    res.status(500).send({ errorMessage: tr("The tickets could not be cancelled. Try again") });
  }
});

/** The chosen complimentary tickets as a PDF to print and cut: four to an A4 page. Paid tickets are never printed. */
router.post("/:id/tickets/print", ensureUserAuthorized, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "complimentary");
  if (!event) return;
  const asked: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const ids = [...new Set(asked.map(String))];
  if (!ids.length) return res.status(400).send({ errorMessage: tr("Choose the tickets to print") });
  if (ids.length > MAX_PRINT_TICKETS) return res.status(400).send({ errorMessage: tr("Print up to {max} tickets at a time", { max: MAX_PRINT_TICKETS }) });
  try {
    // Tickets for the same name come out together, ready to hand over.
    const tickets = await ticketModel
      .find({ _id: { $in: ids.filter((id) => mongoose.Types.ObjectId.isValid(id)) }, event: event._id, ...PRINTABLE })
      .sort({ note: 1, "ticketPackage.title": 1, createdAt: 1, _id: 1 });
    const refused = ids.length - tickets.length;
    if (refused) {
      const why = refused === 1
        ? msg("Only complimentary tickets that are not used can be printed, and {count} of those chosen is not. Choose again.")
        : msg("Only complimentary tickets that are not used can be printed, and {count} of those chosen are not. Choose again.");
      return res.status(400).send({ errorMessage: tr(why, { count: refused }) });
    }
    const pdf = await renderTicketSheets(tickets.map((t) => ticketArt(event, t)), tr("{title} complimentary tickets", { title: event.title }));
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${event.slug || "event"}-tickets.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error("Ticket PDF failed:", err);
    res.status(500).send({ errorMessage: tr("The tickets could not be made. Try again") });
  }
});

/** The SMS a ticket's buyer gets, built the way it is sent, with where it went and how big it is. */
function smsInfo(event: any, ticket: any) {
  const phone = toInternational(ticket.phone ?? ticket.payment?.phone ?? phoneFromPayload(ticket.momoPayload));
  const language = phone ? languageFor(phone) : "fr";
  const text = ticketSms(event, ticket, ticket.ticketPackage, language);
  return {
    text,
    ...smsSize(text),
    language,
    to: phone,
    status: ticket.smsStatus || (phone ? "sent" : "none"),
    ticket: ticketRef(ticket),
    package: ticket.ticketPackage?.title,
    link: ticketLink(ticket),
    qrCode: ticket.qrCode,
    /** Country codes for the resend form's country choice, Burundi first. */
    countries: phoneCountries(),
    resends: ticket.smsResends?.length || 0,
    lastResend: ticket.smsResends?.at(-1)?.at,
  };
}

/** The ticket in :key when it belongs to the event, or null after answering 404 itself. */
async function loadTicket(req: Request, res: Response, event: any) {
  const query = ticketQuery(String(req.params.key));
  const ticket: any = query && (await ticketModel.findOne({ ...query, event: event._id }));
  if (!ticket) res.status(404).send({ errorMessage: tr("Ticket not found") });
  return ticket;
}

/** A reversed ticket is never sent to anyone again. Answers and returns true for one. */
function refuseReversed(res: Response, ticket: any) {
  if (ticket.status !== "reversed") return false;
  res.status(409).send({ errorMessage: cancelledMessage(ticket) });
  return true;
}

/**
 * The SMS a ticket's buyer gets, built the way it is sent, so what the organiser previews is what goes out.
 * `key` is the ticket's code (or the number of one sold before codes), and it must belong to this event.
 */
router.get("/:id/tickets/:key/sms", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "attendees.view");
  if (!event) return;
  const ticket = await loadTicket(req, res, event);
  if (!ticket) return;
  res.send({ ...smsInfo(event, ticket), email: await ticketEmailInfo(ticket), delivery: await ticketDelivery(ticket), reports: reportsConfigured() });
});

/** The SMS of a ticket can be sent again this many times, to keep a typing slip from becoming a flood. */
export const MAX_SMS_RESENDS = 5;

/**
 * Sends a ticket's SMS again: to the number it has, or to a new one when the first was wrong. From then on
 * that number is the ticket's. Only the organiser of the event and admins can. The answer waits for the SMS
 * service, so `sent` is true only when it took the message.
 */
router.post("/:id/tickets/:key/sms", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "attendees.manage");
  if (!event) return;
  const ticket = await loadTicket(req, res, event);
  if (!ticket || refuseReversed(res, ticket)) return;
  const typed = req.body?.phone;
  const digits = typed === undefined || typed === null || typed === "" ? "" : String(typed).replace(/[\s+()-]/g, "");
  const given = /^[67]\d{7}$/.test(digits) ? `257${digits}` : /^\d{10,15}$/.test(digits) ? digits : "";
  if (digits && !given) return res.status(400).send({ errorMessage: tr("Enter the number as 79 123 456, or with the country code") });
  const phone = toInternational(given || ticket.phone || ticket.payment?.phone || phoneFromPayload(ticket.momoPayload));
  if (!phone) return res.status(400).send({ errorMessage: tr("This ticket has no phone number. Enter one to send the SMS to") });
  if ((ticket.smsResends?.length || 0) >= MAX_SMS_RESENDS) {
    return res.status(409).send({ errorMessage: tr("This ticket's SMS has already been sent again {max} times", { max: MAX_SMS_RESENDS }) });
  }
  ticket.phone = phone.replace(/^\+/, "");
  ticket.smsStatus = routeFor(phone) ? "sent" : "unrouted";
  ticket.smsResends = [...(ticket.smsResends || []), { at: new Date(), by: new mongoose.Types.ObjectId(req.user!._id), to: ticket.phone }];
  await ticket.save();
  const info = smsInfo(event, ticket);
  const result = ticket.smsStatus === "sent" ? await sendMessage(phone, info.text, "TIKEVENTZ", { ticket: ticket._id }) : undefined;
  const refused = result?.accepted === false;
  res.send({
    ...info,
    sent: ticket.smsStatus === "sent" && !refused,
    reason: refused ? result?.reason : undefined,
    delivery: await ticketDelivery(ticket),
    reports: reportsConfigured(),
  });
});

/**
 * Sends the email with a ticket again, to the address it has or to a corrected one, which then becomes the ticket's.
 * Same limits and access as sending the SMS again.
 */
router.post("/:id/tickets/:key/email", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "attendees.manage");
  if (!event) return;
  const ticket = await loadTicket(req, res, event);
  if (!ticket || refuseReversed(res, ticket)) return;
  if (!emailConfigured()) return res.status(409).send({ errorMessage: tr("Email is not set up on this server yet") });
  const typed = req.body?.email;
  const given = typed === undefined || typed === null || String(typed).trim() === "" ? null : validEmail(typed);
  if (typed !== undefined && typed !== null && String(typed).trim() !== "" && !given) {
    return res.status(400).send({ errorMessage: tr("That email address does not look right") });
  }
  const to = given || validEmail(ticket.buyer?.email);
  if (!to) return res.status(400).send({ errorMessage: tr("This ticket has no email address. Enter one to send it to") });
  const before = await ticketEmailInfo(ticket);
  if (before.resends >= MAX_EMAIL_RESENDS) {
    return res.status(409).send({ errorMessage: tr("This ticket's email has already been sent again {max} times", { max: MAX_EMAIL_RESENDS }) });
  }
  if (given && given !== ticket.buyer?.email) {
    ticket.buyer = { name: ticket.buyer?.name, email: given };
    await ticket.save();
  }
  const phone = toInternational(ticket.phone ?? ticket.payment?.phone ?? phoneFromPayload(ticket.momoPayload));
  await emailTickets(to, [ticket], event, { name: ticket.buyer?.name, phone, resend: true, by: new mongoose.Types.ObjectId(req.user!._id) });
  res.send(await ticketEmailInfo(ticket));
});

router.get("/:id/attendees.csv", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "attendees.view");
  if (!event) return;
  const tickets = await ticketModel.find({ event: event._id }).sort({ createdAt: 1, _id: 1 });
  // Two more columns, only for an event with tickets that admit several people; the others export as they always did.
  const groups = hasGroups(event);
  const rows = [[msg("ticket"), msg("package"), msg("status"), msg("phone"), msg("buyer"), msg("email"), msg("amount"), msg("currency"), msg("purchased_at"), msg("checked_in_at"), ...(groups ? [msg("admits"), msg("entered")] : [])].map((heading) => tr(heading) as any)];
  for (const t of tickets as any[]) {
    rows.push([
      ticketRef(t),
      t.ticketPackage?.title,
      tr(t.status ?? ""),
      toInternational(t.payment?.phone ?? t.momoPayload?.payer?.partyId) || "",
      t.buyer?.name,
      t.buyer?.email,
      !showsMoney(req.user!) ? "" : t.complimentary || t.status === "reversed" ? 0 : (t.payment?.amount ?? t.momoPayload?.amount),
      t.payment?.currency ?? t.ticketPackage?.currency ?? "",
      t.createdAt ? formatStamp(t.createdAt) : "",
      t.status === "consumed" && t.updatedAt ? formatStamp(t.updatedAt) : "",
      ...(groups ? (({ admits, entered }) => [admits, entered])(entryOf(t, event)) : []),
    ]);
  }
  const name = `${event.title}`.replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "event";
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${name}-attendees.csv"`);
  res.send(csvFile(rows));
});

/** One SMS to every distinct ticket holder of the event, prefixed with the event title. */
router.post("/:id/broadcast", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "messages");
  if (!event) return;
  const message = String(req.body?.message || "").trim();
  if (!message) return res.status(400).send({ errorMessage: tr("Write the message to send") });
  if (message.length > BROADCAST_MAX) return res.status(400).send({ errorMessage: tr("Keep the message under {max} characters", { max: BROADCAST_MAX }) });
  const tickets = await ticketModel.find({ event: event._id, ...LIVE_TICKETS }).select("payment.phone momoPayload.payer.partyId");
  const phones = new Set<string>();
  for (const t of tickets as any[]) {
    const phone = toInternational(t.payment?.phone ?? t.momoPayload?.payer?.partyId);
    if (phone) phones.add(phone);
  }
  for (const phone of phones) sendMessage(phone, `${event.title}: ${message}`, "TIKEVENTZ");
  res.send({ recipients: phones.size });
});

/** Postpone, cancel, or take either back. Everything else about an event's state follows its dates. */
router.post("/:id/status", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const action = String(req.body?.action || "");
  const status = Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
  if (!status) return res.status(400).send({ errorMessage: tr("Choose postpone, cancel or resume") });
  const state = eventState(event);
  const over = endOf(event) <= new Date();
  const refuse = (errorMessage: string) => res.status(409).send({ errorMessage: tr(errorMessage) });

  if (action === "resume") {
    if (state !== "postponed" && state !== "cancelled") return refuse(msg("This event is already going ahead"));
    if (over) return refuse(msg("Its dates have passed. Save new dates first"));
  } else if (state === "ended") {
    return refuse(msg("This event has already ended"));
  } else if (action === "postpone" && state === "cancelled") {
    return refuse(msg("This event is cancelled. Undo the cancellation first"));
  }
  try {
    const updated = await eventModel.findByIdAndUpdate(event._id, { $set: { status } }, { new: true });
    res.send(publicEvent(updated));
  } catch (err) {
    res.status(500).send({ errorMessage: failureText(err) });
  }
});

router.post("/", ensureUserAuthorized, allowOwn(["events.manage"], "organiser"), async (req, res) => {
  try {
    // The slug comes from the title, and a new event is simply scheduled.
    const { owner, slug, status, ...fields } = req.body || {};
    const problem = newDatesProblem(fields);
    if (problem) return res.status(400).send({ errorMessage: problem });
    const made = newPackages(fields.packages);
    if (made.error) return res.status(400).send({ errorMessage: made.error });
    const doc = {
      ...fields,
      ...(fields.packages !== undefined && { packages: made.packages }),
      owner: can(req.user, "events.manage") && owner ? owner : (ownerOf(req.user!) ?? req.user!._id), // a member's events are their organiser's
    };
    res.status(201).send(await createEvent(doc));
  } catch (err) {
    res.status(400).send({ errorMessage: failureText(err) });
  }
});

router.put("/:id", ensureUserAuthorized, async (req, res) => {
  const event = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const updates: any = {};
  for (const key of EDITABLE) {
    if (req.body?.[key] !== undefined) updates[key] = req.body[key];
  }
  const timing = dateChanges(event, req.body || {});
  if (timing.error) return res.status(400).send({ errorMessage: timing.error });
  Object.assign(updates, timing.set);
  let waiting: string[] = [];
  if (Array.isArray(updates.packages)) {
    waiting = await countNewLimits(event, updates.packages);
    const merged = mergePackages(event.packages as any[], updates.packages);
    if (merged.error) return res.status(400).send({ errorMessage: merged.error });
    const lowered = await admitsBelowEntered(event._id, merged.packages!);
    if (lowered) return res.status(400).send({ errorMessage: lowered });
    updates.packages = merged.packages;
  }
  if (req.user!.role === "admin" && req.body?.owner) updates.owner = req.body.owner;
  try {
    const updated = await eventModel.findByIdAndUpdate(
      event._id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    await holdSeats(waiting);
    res.send(updated);
  } catch (err) {
    res.status(400).send({ errorMessage: failureText(err) });
  }
});

export default router;
