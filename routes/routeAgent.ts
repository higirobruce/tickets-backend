import { Router, Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { allow, ensureUserAuthorized, requireRole, AuthUser } from "../middleware/auth";
import { can } from "../services/rights";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { eventModel } from "../models/events";
import { userModel } from "../models/users";
import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { ticketModel } from "../models/tickets";
import { seesEveryEvent, workableEventIds } from "../services/access";
import { approvePayment, rejectPayment, normaliseTransactionId } from "../services/merchant";
import { normaliseQuantity, startPayment } from "../services/payments";
import { ticketRef } from "../services/ticketCodes";
import { EMAIL_NEEDED, validEmail } from "../services/email";
import { reversePayment, wasUsed } from "../services/reversal";
import { similarPayments } from "../services/similarPayments";
import { merchantList, merchantView } from "../services/merchantProfiles";
import { contains, digitsOf, pageOf, searchText } from "../services/paging";
import { fail } from "./routePayments";
import { msg, tr, trNumber } from "../services/i18n";

/** Merchant code payments, for agents (their merchant codes, on their assigned events) and for the platform (everything). */
const router = Router();
router.use(ensureUserAuthorized, allow(["desk"], "agent"));

const NOT_YOURS = msg("You are not assigned to this event");
const NOT_YOUR_CODE = msg("This merchant code is not one of yours");

async function mayHandle(user: AuthUser, eventId: unknown) {
  if (seesEveryEvent(user, "desk")) return true;
  return (await workableEventIds(user)).some((id) => String(id) === String(eventId));
}

const mayTake = (user: AuthUser, merchantId: unknown) => seesEveryEvent(user, "desk") || Boolean(user.merchants?.includes(String(merchantId)));

/** The payments a person works on: for an agent, those to their merchant codes for their events. */
async function scopeOf(user: AuthUser) {
  if (seesEveryEvent(user, "desk")) return {};
  const codes = (user.merchants || []).map((id) => new mongoose.Types.ObjectId(id));
  return { event: { $in: await workableEventIds(user) }, "merchant._id": { $in: codes } };
}

/** The codes the caller may record payments to, and where an agent sells. */
router.get("/desk", async (req, res) => {
  if (seesEveryEvent(req.user!, "desk")) return res.send({ merchants: await merchantList() });
  const [merchants, me] = await Promise.all([
    merchantModel.find({ _id: { $in: req.user!.merchants || [] } }).sort({ name: 1, _id: 1 }),
    userModel.findById(req.user!._id).select("pointOfSale"),
  ]);
  const place = me?.pointOfSale ? await pointOfSaleModel.findById(me.pointOfSale) : null;
  res.send({ merchants: merchants.map(merchantView), pointOfSale: place ? { name: place.name, address: place.address } : null });
});

/** What an agent needs to find a payment in the merchant records, and what was decided about it. */
async function describe(payments: any[], admin = false) {
  const [events, people, tickets] = await Promise.all([
    eventModel.find({ _id: { $in: payments.map((p) => p.event) } }).select("title date"),
    userModel.find({ _id: { $in: payments.flatMap((p) => [p.reviewedBy, p.reversal?.by]).filter(Boolean) } }).select("firstName lastName email"),
    ticketModel.find({ _id: { $in: payments.flatMap((p) => p.tickets || []) } }).select("code number status admitted"),
  ]);
  const byId = (list: any[]) => new Map(list.map((x) => [String(x._id), x]));
  const eventOf = byId(events);
  const person = byId(people);
  const ticket = byId(tickets);
  const nameOf = (who: any) => (who ? [who.firstName, who.lastName].filter(Boolean).join(" ") || who.email : undefined);
  return payments.map((p) => {
    const who = person.get(String(p.reviewedBy));
    const event = eventOf.get(String(p.event));
    return {
      refId: p.refId,
      status: p.status,
      transactionId: p.transactionId,
      amount: p.amount,
      currency: p.currency,
      phone: p.phone,
      ticketPhone: p.ticketPhone,
      quantity: p.quantity,
      package: p.ticketPackage?.title,
      merchant: p.merchant ? { code: p.merchant.code, name: p.merchant.name } : null,
      event: event ? { title: event.title, date: event.date } : null,
      buyer: p.buyer?.name,
      createdAt: p.createdAt,
      decidedAt: p.reviewedAt || p.releasedAt,
      decidedBy: nameOf(who),
      direct: Boolean(p.direct),
      rejectionReason: p.rejectionReason,
      issueError: p.issueError,
      tickets: (p.tickets || []).map((id: any) => ticket.get(String(id))).filter(Boolean).map(ticketRef),
      ...(p.reversal && { reversal: { at: p.reversal.at, reason: p.reversal.reason, by: nameOf(person.get(String(p.reversal.by))) } }),
      // What the admin is told before reversing: who will hear of it, and whether it is too late.
      ...(admin && { email: p.buyer?.email, used: (p.tickets || []).filter((id: any) => ticket.get(String(id)) && wasUsed(ticket.get(String(id)))).length }),
    };
  });
}

/** `view=waiting` is the queue, oldest first; `view=done` is what was decided, newest first. A page at a time, with search. */
router.get("/payments", async (req, res) => {
  const done = req.query.view === "done";
  const scope = await scopeOf(req.user!);
  const status = done
    ? { $in: [PaymentStatuses.successful, PaymentStatuses.reversed, PaymentStatuses.failed, PaymentStatuses.expired] }
    : { $in: [PaymentStatuses.pending, PaymentStatuses.issuing] };
  const filter: any = { ...scope, provider: "merchant", status };
  const text = searchText(req.query.q);
  if (text) {
    const digits = digitsOf(text);
    const events = await eventModel.find({ title: contains(text) }).select("_id");
    filter.$or = [
      { transactionId: contains(text) },
      { refId: contains(text) },
      { "buyer.name": contains(text) },
      { "ticketPackage.title": contains(text) },
      { "merchant.code": contains(text) },
      { "merchant.name": contains(text) },
      { event: { $in: events.map((e) => e._id) } },
      ...(digits ? [{ phone: contains(digits) }] : []),
    ];
  }
  const total = await paymentModel.countDocuments(filter);
  const { size, pages, page, skip } = pageOf(req.query, total);
  const payments = await paymentModel
    .find(filter)
    .sort({ createdAt: done ? -1 : 1, _id: done ? -1 : 1 })
    .skip(skip)
    .limit(size);
  const body: any = { payments: await describe(payments, req.user!.role === "admin"), total, page, pages, size };

  if (done) {
    // What each person confirmed, to set against the merchant records. An agent sees their own.
    // Everyone's totals are money figures; without the right to them a person sees their own.
    const mine = can(req.user, "revenue") ? {} : { reviewedBy: new mongoose.Types.ObjectId(req.user!._id) };
    const sums = await paymentModel.aggregate([
      { $match: { provider: "merchant", status: PaymentStatuses.successful, ...mine } },
      { $group: { _id: { by: "$reviewedBy", currency: "$currency" }, payments: { $sum: 1 }, amount: { $sum: "$receivedAmount" }, direct: { $sum: { $cond: ["$direct", 1, 0] } } } },
    ]);
    const people = await userModel.find({ _id: { $in: sums.map((s) => s._id.by) } }).select("firstName lastName email");
    const names = new Map(people.map((p) => [String(p._id), [p.firstName, p.lastName].filter(Boolean).join(" ") || p.email]));
    body.totals = sums
      .map((s) => ({ name: names.get(String(s._id.by)) || "Removed account", currency: s._id.currency, payments: s.payments, direct: s.direct, amount: s.amount }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }
  res.send(body);
});

/** Lets the caller act on the payment in :refId when it is for one of their events and to one of their codes. */
async function guard(req: Request, res: Response, next: NextFunction) {
  const payment = await paymentModel.findOne({ refId: String(req.params.refId), provider: "merchant" }).select("event merchant");
  if (!payment) return res.status(404).send({ errorMessage: tr("Unknown payment reference") });
  if (!(await mayHandle(req.user!, payment.event))) return res.status(403).send({ errorMessage: tr(NOT_YOURS) });
  if (!mayTake(req.user!, (payment as any).merchant?._id)) return res.status(403).send({ errorMessage: tr(NOT_YOUR_CODE) });
  next();
}

router.post("/payments/:refId/approve", guard, async (req, res, next) => {
  try {
    const result = await approvePayment(String(req.params.refId), req.user!, req.body?.amount);
    res.status(result.code).send(result.body);
  } catch (err) {
    fail(res, next, err);
  }
});

router.post("/payments/:refId/reject", guard, async (req, res, next) => {
  try {
    const result = await rejectPayment(String(req.params.refId), req.user!, req.body?.reason);
    // A rejection that went through is a success for the agent.
    res.status(result.code).send(result.body);
  } catch (err) {
    fail(res, next, err);
  }
});

/** Takes a confirmed payment back. Full admins only: no right given to anyone else opens this. */
router.post("/payments/:refId/reverse", requireRole("admin"), async (req, res, next) => {
  try {
    const result = await reversePayment(String(req.params.refId), req.user!, req.body || {});
    res.status(result.code).send(result.body);
  } catch (err) {
    fail(res, next, err);
  }
});

/** A buyer who called or came in person: the agent has seen the money, and records and issues in one step. */
router.post("/register", async (req, res, next) => {
  const { eventId, packageId, quantity, phone, transactionId, amount, buyer, merchantId } = req.body || {};
  try {
    if (!mongoose.Types.ObjectId.isValid(String(eventId)) || !(await mayHandle(req.user!, eventId))) {
      return res.status(403).send({ errorMessage: tr(NOT_YOURS) });
    }
    if (!merchantId || !mongoose.Types.ObjectId.isValid(String(merchantId))) return res.status(400).send({ errorMessage: tr("Choose the merchant code that was paid") });
    if (!mayTake(req.user!, merchantId)) return res.status(403).send({ errorMessage: tr(NOT_YOUR_CODE) });
    const event = await eventModel.findById(String(eventId));
    const pkg: any = event?.packages?.find((p: any) => String(p._id) === String(packageId));
    if (!pkg) return res.status(400).send({ errorMessage: tr("Choose a ticket package") });
    const due = pkg.price * normaliseQuantity(quantity);
    if (Number(amount) !== due) {
      return res.status(400).send({ errorMessage: tr("The amount received must be exactly {amount}", { amount: `${trNumber(due)} ${pkg.currency}` }) });
    }
    if (!normaliseTransactionId(transactionId)) return res.status(400).send({ errorMessage: tr("Enter the transaction ID from the payment") });
    if (!validEmail(buyer?.email)) return res.status(400).send({ errorMessage: tr(EMAIL_NEEDED) });

    // Asked for by screens that can show the question; the agent answers it with `confirmDuplicate`.
    if (req.body.warnDuplicates && !req.body.confirmDuplicate) {
      const similar = await similarPayments(String(merchantId), normaliseTransactionId(transactionId)!, due);
      if (similar.length) return res.status(409).send({ errorMessage: tr("This looks like a payment already recorded"), similar });
    }

    const started = await startPayment({ provider: "merchant", eventId, packageId, quantity, phone, buyer, transactionId, merchantId, direct: true });
    if (started.code !== 202) return res.status(started.code).send(started.body);
    const result = await approvePayment(started.body.refId, req.user!, amount);
    res.status(result.code).send(result.body);
  } catch (err) {
    fail(res, next, err);
  }
});

export default router;
