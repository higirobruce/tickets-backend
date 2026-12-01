import { Router, Request, Response } from "express";
import mongoose from "mongoose";
import { ticketModel } from "../models/tickets";
import { Statuses } from "../models/events";
import { findTicket, getAllTickets, getTicketById } from "../controllers/controllerTickets";
import { ensureUserAuthorized, AuthUser } from "../middleware/auth";
import { gateTicketMisses, publicTicketMisses } from "../middleware/ticketLimits";
import { webUrl } from "../services/tickets";
import { seesEveryEvent, ticketScope } from "../services/access";
import { eventModel } from "../models/events";
import { publicEvent } from "../services/events";
import { paidAmount, paidCurrency } from "../services/reporting";
import { formatDateTime } from "../services/format";
import { isObjectId } from "../services/slugs";
import { ticketKey, ticketQuery } from "../services/ticketCodes";

let router = Router();

function ticketPage(ticket: any, showOnly: boolean) {
  const base = `${webUrl()}/tickets/${ticketKey(ticket)}`;
  return showOnly ? `${base}?showOnly=1` : base;
}

/** What anyone holding a ticket's code may see: nothing about the buyer or the payment. */
function publicTicket(ticket: any) {
  const { title, price, currency } = ticket.ticketPackage || {};
  return {
    ...(ticket.code ? { code: ticket.code } : { number: ticket.number }),
    qrCode: ticket.qrCode,
    status: ticket.status,
    ticketPackage: { title, price, currency },
    event: ticket.event,
    updatedAt: ticket.updatedAt,
  };
}

/** Admins and platform staff handle every ticket; organisers and their staff only their own events'. */
async function mayHandle(user: AuthUser, ticket: any) {
  if (seesEveryEvent(user)) return true;
  return Boolean(await ticketScope(user, ticket.event ? String(ticket.event) : "none"));
}

function sendError(res: Response, err: unknown, status = 500) {
  res.status(status).send({ errorMessage: `${err}` });
}

router.get("/", ensureUserAuthorized, async (req, res) => {
  try {
    const event = typeof req.query.event === "string" ? req.query.event : undefined;
    const scope = await ticketScope(req.user!, event);
    if (!scope) return res.status(403).send({ errorMessage: "You do not manage this event" });
    res.send(await getAllTickets(scope));
  } catch (err) {
    sendError(res, err);
  }
});

/** The SMS link and the QR code land here and move on to the website's ticket page. */
const openOnWebsite = (showOnly: (req: Request) => boolean) => async (req: Request, res: Response) => {
  const ticket = await findTicket(String(req.params.key));
  if (ticket) res.redirect(ticketPage(ticket, showOnly(req)));
  else res.status(404).send({ errorMessage: "Ticket not found" });
};
router.get("/show/:key", publicTicketMisses, openOnWebsite(() => true));
router.get("/validate/:key", publicTicketMisses, openOnWebsite((req) => Boolean(req.query.showOnly)));

const consume = async (req: Request, res: Response) => {
  const existing = await findTicket(String(req.params.key));
  if (!existing) return res.status(404).send({ errorMessage: "Ticket not found" });
  if (!(await mayHandle(req.user!, existing))) {
    return res.status(403).send({ errorMessage: "This ticket is not for one of your events" });
  }
  const ticket = await ticketModel.findOneAndUpdate(
    { _id: existing._id, status: { $in: [Statuses.pending, Statuses.sold] } },
    { $set: { status: Statuses.consumed, consumedBy: req.user!._id } },
    { new: true }
  );
  if (ticket) res.send(ticket);
  else res.status(409).send({ errorMessage: "Ticket already admitted" });
};
router.get("/consume/:key", ensureUserAuthorized, gateTicketMisses, consume);
router.post("/consume/:key", ensureUserAuthorized, gateTicketMisses, consume);

/** Accepts what the gate types, or the full link encoded in the QR code. */
function keyFromScan(text: string) {
  const link = text.match(/\/tickets\/(?:(?:validate|show|byNumber)\/)?([^/?#]+)/);
  return link ? link[1] : text.trim();
}

/** Gate scanning. GET looks a ticket up; POST admits it. Both answer with the ticket and its event. */
const scan = (admit: boolean) => async (req: Request, res: Response) => {
  const key = keyFromScan(String(req.params.code));
  if (!ticketQuery(key)) return res.status(400).send({ errorMessage: "That code is not a ticket" });
  const existing = await findTicket(key);
  if (!existing) return res.status(404).send({ errorMessage: "Ticket not found" });
  if (!(await mayHandle(req.user!, existing))) {
    return res.status(403).send({ errorMessage: "This ticket is not for one of your events" });
  }
  const event = existing.event ? publicEvent(await eventModel.findById(existing.event)) : null;
  if (!admit) return res.send({ ticket: existing, event, admitted: false });

  const ticket = await ticketModel.findOneAndUpdate(
    { _id: existing._id, status: { $in: [Statuses.pending, Statuses.sold] } },
    { $set: { status: Statuses.consumed, consumedBy: req.user!._id } },
    { new: true }
  );
  if (!ticket) {
    return res.status(409).send({
      errorMessage: `Ticket already admitted at ${formatDateTime(existing.updatedAt) || "an earlier scan"}`,
      ticket: existing,
      event,
      admitted: false,
    });
  }
  res.send({ ticket, event, admitted: true });
};
router.get("/scan/:code", ensureUserAuthorized, gateTicketMisses, scan(false));
router.post("/scan/:code", ensureUserAuthorized, gateTicketMisses, scan(true));

router.get("/summary", ensureUserAuthorized, async (req, res) => {
  try {
    const event = typeof req.query.event === "string" ? req.query.event : undefined;
    const from = typeof req.query.from === "string" ? new Date(req.query.from) : undefined;
    const scope = await ticketScope(req.user!, event);
    if (!scope) return res.status(403).send({ errorMessage: "You do not manage this event" });
    res.send(await getTicketsSummary({ scope, from }));
  } catch (err) {
    sendError(res, err);
  }
});

/** A code (or an older number) opens the public view. A database id is for logged-in managers only. */
router.get(
  "/:key",
  publicTicketMisses,
  async (req, res, next) => {
    const key = String(req.params.key);
    if (isObjectId(key)) return next();
    const ticket = await findTicket(key);
    if (ticket) res.send(publicTicket(ticket));
    else res.status(404).send({ errorMessage: "Ticket not found" });
  },
  ensureUserAuthorized,
  async (req: Request, res: Response) => {
    const ticket = await getTicketById(String(req.params.key));
    if (!ticket) return res.status(404).send({ errorMessage: "Ticket not found" });
    if (!(await mayHandle(req.user!, ticket))) {
      return res.status(403).send({ errorMessage: "This ticket is not for one of your events" });
    }
    res.send(ticket);
  }
);

export default router;

/** Paid tickets per package and currency; amounts in different currencies are never added together. */
export async function getTicketsSummary(filter: { scope?: any; from?: Date } = {}) {
  const match: any = { $or: [{ payment: { $ne: null } }, { momoPayload: { $ne: null } }], ...(filter.scope || {}) };
  if (filter.from && !isNaN(filter.from.getTime())) match.createdAt = { $gte: filter.from };

  return ticketModel.aggregate([
    { $match: match },
    { $group: { _id: { title: "$ticketPackage.title", currency: paidCurrency }, count: { $count: {} }, total: { $sum: paidAmount } } },
    { $project: { _id: 0, title: "$_id.title", currency: "$_id.currency", count: 1, total: 1 } },
    { $sort: { title: -1, currency: 1 } },
  ]);
}
