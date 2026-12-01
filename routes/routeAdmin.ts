import { Router } from "express";
import mongoose from "mongoose";
import { ensureUserAuthorized, publicUser, requireRole, roleOf, ROLES } from "../middleware/auth";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { ticketModel } from "../models/tickets";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { checkPayment, releaseReservation } from "../services/payments";
import { fail } from "./routePayments";
import { isComplimentary, isPaid, paidAmount, paidCurrency, revenueByCurrency, Revenue } from "../services/reporting";
import { notifyActivated, statusOf } from "../services/accounts";
import { contains, digitsOf, pageOf, searchText } from "../services/paging";

let router = Router();
router.use(ensureUserAuthorized, requireRole("admin"));

const isConsumed = { $cond: [{ $eq: ["$status", "consumed"] }, 1, 0] };

/** Adds one event's per-currency lines into an organiser's running Revenue. */
function addRevenue(into: Revenue, currency: string, amount: number, tickets: number) {
  const line = into.find((r) => r.currency === currency);
  if (line) {
    line.amount += amount;
    line.tickets += tickets;
  } else into.push({ currency, amount, tickets });
}

/** Platform-wide numbers plus one row per organiser. */
router.get("/overview", async (req, res) => {
  const [organisers, eventsCount, [ticketTotals], revenue, perEvent, recentEvents] = await Promise.all([
    userModel.find({ role: "organiser" }).select("-password -salt -reset").sort({ createdAt: -1 }),
    eventModel.countDocuments(),
    ticketModel.aggregate([
      { $group: { _id: null, tickets: { $sum: 1 }, paid: { $sum: isPaid }, complimentary: { $sum: isComplimentary }, consumed: { $sum: isConsumed } } },
    ]),
    revenueByCurrency(),
    ticketModel.aggregate([
      { $match: { event: { $ne: null } } },
      {
        $group: {
          _id: { event: "$event", currency: paidCurrency },
          tickets: { $sum: 1 },
          paid: { $sum: isPaid },
          complimentary: { $sum: isComplimentary },
          amount: { $sum: paidAmount },
        },
      },
    ]),
    eventModel.find().sort({ createdAt: -1 }).limit(10).populate("owner", "organisation email firstName lastName status"),
  ]);

  const statsByEvent = new Map<string, any[]>();
  for (const p of perEvent as any[]) {
    const key = String(p._id.event);
    statsByEvent.set(key, [...(statsByEvent.get(key) || []), p]);
  }

  const events = await eventModel.find().select("owner date published");
  const byOwner = new Map<string, { events: number; upcoming: number; tickets: number; paid: number; complimentary: number; revenue: Revenue }>();
  for (const e of events as any[]) {
    const key = String(e.owner || "");
    const row = byOwner.get(key) || { events: 0, upcoming: 0, tickets: 0, paid: 0, complimentary: 0, revenue: [] };
    row.events += 1;
    if (e.published !== false && e.date > new Date()) row.upcoming += 1;
    for (const stats of statsByEvent.get(String(e._id)) || []) {
      row.tickets += stats.tickets;
      row.paid += stats.paid;
      row.complimentary += stats.complimentary;
      // Unpaid tickets still form a currency group; they add no revenue line.
      if (stats.paid) addRevenue(row.revenue, stats._id.currency, stats.amount, stats.paid);
    }
    byOwner.set(key, row);
  }
  for (const row of byOwner.values()) row.revenue.sort((a, b) => b.amount - a.amount);

  const t = ticketTotals || { tickets: 0, paid: 0, complimentary: 0, consumed: 0 };
  const rows = organisers.map((o: any) => ({
    ...publicUser(o),
    status: statusOf(o),
    ...(byOwner.get(String(o._id)) || { events: 0, upcoming: 0, tickets: 0, paid: 0, complimentary: 0, revenue: [] }),
  }));
  // Accounts waiting for approval come first; otherwise newest first, as found.
  rows.sort((a: any, b: any) => Number(b.status === "pending") - Number(a.status === "pending"));
  const pending = rows.filter((row: any) => row.status === "pending").length;

  res.send({
    totals: { organisers: organisers.length, pending, events: eventsCount, tickets: t.tickets, paid: t.paid, complimentary: t.complimentary, revenue, consumed: t.consumed },
    organisers: rows,
    recentEvents,
  });
});

router.put("/users/:id", async (req, res) => {
  const id = String(req.params.id);
  const role = req.body?.role;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).send({ errorMessage: "User not found" });
  if (!ROLES.includes(role)) return res.status(400).send({ errorMessage: `Role must be one of ${ROLES.join(", ")}` });
  const user = await userModel.findByIdAndUpdate(id, { $set: { role } }, { new: true });
  if (!user) return res.status(404).send({ errorMessage: "User not found" });
  res.send(publicUser(user));
});

/** Activates, deactivates or reactivates an account. Admin accounts cannot be deactivated, so nobody is locked out. */
router.put("/users/:id/status", async (req, res) => {
  const id = String(req.params.id);
  const status = req.body?.status;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).send({ errorMessage: "User not found" });
  if (status !== "active" && status !== "deactivated") return res.status(400).send({ errorMessage: "Status must be active or deactivated" });
  const user = await userModel.findById(id);
  if (!user) return res.status(404).send({ errorMessage: "User not found" });
  if (status === "deactivated" && roleOf(user) === "admin") {
    return res.status(400).send({ errorMessage: "Admin accounts cannot be deactivated" });
  }
  if (statusOf(user) !== status) {
    user.status = status;
    user.statusHistory.push({ status, by: new mongoose.Types.ObjectId(req.user!._id), at: new Date() });
    await user.save();
    if (status === "active") notifyActivated(user);
  }
  res.send({ ...publicUser(user), status: statusOf(user) });
});

/**
 * Payment ledger for support, a page at a time, newest first. `select` is an allowlist so request/response
 * payloads (which hold credentials) never leave the server. The search matches the reference, the
 * transaction ID, the phone and the buyer's name.
 */
router.get("/payments", async (req, res, next) => {
  const { status, provider } = req.query;
  const filter: Record<string, any> = {};
  if (typeof status === "string" && status) filter.status = status;
  if (typeof provider === "string" && provider) filter.provider = provider;
  const text = searchText(req.query.q);
  if (text) {
    const digits = digitsOf(text);
    filter.$or = [
      { refId: contains(text) },
      { transactionId: contains(text) },
      { "buyer.name": contains(text) },
      ...(digits ? [{ phone: contains(digits) }] : []),
    ];
  }
  try {
    const total = await paymentModel.countDocuments(filter);
    const { size, pages, page, skip } = pageOf(req.query, total);
    const payments = await paymentModel
      .find(filter)
      .select("refId provider providerRef transactionId status amount currency phone event quantity issueError releasedBy releasedAt createdAt updatedAt")
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(size);
    res.send({ payments, total, page, pages, size });
  } catch (err) {
    next(err);
  }
});

/** Re-check a stuck payment with its provider and settle it (issues the ticket on success). */
router.post("/payments/:refId/verify", async (req, res, next) => {
  try {
    const r = await checkPayment(String(req.params.refId));
    res.status(r.code).send(r.body);
  } catch (err) {
    fail(res, next, err);
  }
});

/**
 * Gives up on a pending payment whose provider never answers (e.g. a Lumicash verify that keeps
 * timing out) so its seats go back on sale. It never issues tickets: there is no "mark as paid".
 */
router.post("/payments/:refId/release", async (req, res, next) => {
  const refId = String(req.params.refId);
  try {
    const released = await paymentModel.findOneAndUpdate(
      { refId, status: PaymentStatuses.pending },
      // A released merchant payment frees its transaction ID as well as its seats.
      { $set: { status: PaymentStatuses.expired, releasedBy: req.user!._id, releasedAt: new Date() }, $unset: { claimedTransactionId: "" } },
      { returnDocument: "after" }
    );
    if (!released) {
      if (!(await paymentModel.exists({ refId }))) return res.status(404).send({ errorMessage: "Unknown payment reference" });
      return res.status(409).send({ errorMessage: "Only a pending payment can be released" });
    }
    await releaseReservation(released);
    res.send({ refId, status: PaymentStatuses.expired });
  } catch (err) {
    next(err);
  }
});

export default router;
