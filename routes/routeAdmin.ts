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
import { notifyActivated, statusOf, textOf } from "../services/accounts";
import { ledgerCsv, ledgerPage } from "../services/paymentLedger";
import { validEmail } from "../services/email";
import { msg, tr } from "../services/i18n";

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
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).send({ errorMessage: tr("User not found") });
  if (!ROLES.includes(role)) return res.status(400).send({ errorMessage: tr("Role must be one of {roles}", { roles: ROLES.join(", ") }) });
  const user = await userModel.findByIdAndUpdate(id, { $set: { role } }, { new: true });
  if (!user) return res.status(404).send({ errorMessage: tr("User not found") });
  res.send(publicUser(user));
});

/** A required or optional line of text as sent: trimmed, or null when it is not text or is too long. */
/**
 * Corrects an organiser's own details. Only what is sent changes; the password, role and status are not touched.
 * The email is also their username.
 */
router.put("/users/:id/profile", async (req, res) => {
  const id = String(req.params.id);
  const user: any = mongoose.Types.ObjectId.isValid(id) ? await userModel.findById(id) : null;
  if (!user || roleOf(user) !== "organiser") return res.status(404).send({ errorMessage: tr("Organiser not found") });
  const { organisation, firstName, lastName, email, phoneNumber } = req.body || {};
  const refuse = (errorMessage: string) => res.status(400).send({ errorMessage: tr(errorMessage) });

  for (const [field, value, missing] of [
    ["organisation", organisation, msg("Enter the organisation name")],
    ["firstName", firstName, msg("Enter the first name")],
    ["lastName", lastName, ""],
  ] as const) {
    if (value === undefined) continue;
    const text = textOf(value);
    if (text === null) return refuse(msg("Names can be up to 100 characters"));
    if (!text && missing) return refuse(missing);
    user[field] = text;
  }

  if (email !== undefined) {
    const next = validEmail(email);
    if (!next) return refuse(msg("Enter a valid email address"));
    if (next !== user.email) {
      user.email = next;
      user.reset = undefined; // a reset link or code sent for the old address must not still work
    }
  }

  // null removes the number.
  if (phoneNumber !== undefined) {
    const countryCode = String(phoneNumber?.countryCode ?? "");
    const phone = String(phoneNumber?.phone ?? "");
    if (phoneNumber !== null && !(/^\d{1,4}$/.test(countryCode) && /^\d{6,12}$/.test(phone))) return refuse(msg("Enter a valid phone number"));
    user.phoneNumber = phoneNumber === null ? undefined : { countryCode, phone };
  }

  try {
    await user.save();
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).send({ errorMessage: tr("An account with this email already exists") });
    throw err;
  }
  res.send({ ...publicUser(user), status: statusOf(user) });
});

/** Activates, deactivates or reactivates an account. Admin accounts cannot be deactivated, so nobody is locked out. */
router.put("/users/:id/status", async (req, res) => {
  const id = String(req.params.id);
  const status = req.body?.status;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).send({ errorMessage: tr("User not found") });
  if (status !== "active" && status !== "deactivated") return res.status(400).send({ errorMessage: tr("Status must be active or deactivated") });
  const user = await userModel.findById(id);
  if (!user) return res.status(404).send({ errorMessage: tr("User not found") });
  if (status === "deactivated" && roleOf(user) === "admin") {
    return res.status(400).send({ errorMessage: tr("Admin accounts cannot be deactivated") });
  }
  if (statusOf(user) !== status) {
    user.status = status;
    user.statusHistory.push({ status, by: new mongoose.Types.ObjectId(req.user!._id), at: new Date() });
    await user.save();
    if (status === "active") notifyActivated(user);
  }
  res.send({ ...publicUser(user), status: statusOf(user) });
});

/** Payment ledger for support, a page at a time, newest first, with a count of each status. */
router.get("/payments", async (req, res, next) => {
  try {
    res.send(await ledgerPage(req.query));
  } catch (err) {
    next(err);
  }
});

/** The ledger under the same filters as a spreadsheet. */
router.get("/payments.csv", async (req, res, next) => {
  try {
    const csv = await ledgerCsv(req.query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="payments.csv"');
    res.send(csv);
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
      if (!(await paymentModel.exists({ refId }))) return res.status(404).send({ errorMessage: tr("Unknown payment reference") });
      return res.status(409).send({ errorMessage: tr("Only a pending payment can be released") });
    }
    await releaseReservation(released);
    res.send({ refId, status: PaymentStatuses.expired });
  } catch (err) {
    next(err);
  }
});

export default router;
