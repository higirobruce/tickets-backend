import { Router } from "express";
import mongoose from "mongoose";
import { allow, ensureUserAuthorized, publicUser, requireRole, roleOf, ROLES, AuthUser } from "../middleware/auth";
import { can } from "../services/rights";
import { showsMoney } from "../services/redact";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { LIVE_TICKETS, ticketModel } from "../models/tickets";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { checkPayment, releaseReservation } from "../services/payments";
import { fail } from "./routePayments";
import { isComplimentary, isPaid, paidAmount, paidCurrency, revenueByCurrency, Revenue } from "../services/reporting";
import { notifyActivated, statusOf, textOf } from "../services/accounts";
import { mayManage } from "../services/team";
import { ledgerCsv, ledgerPage } from "../services/paymentLedger";
import { validEmail } from "../services/email";
import { msg, tr } from "../services/i18n";

let router = Router();
// The platform's people only. Each route below then names what it takes.
router.use(ensureUserAuthorized, requireRole("admin", "platform"));

const isConsumed = { $cond: [{ $eq: ["$status", "consumed"] }, 1, 0] };

/** Adds one event's per-currency lines into an organiser's running Revenue. */
function addRevenue(into: Revenue, currency: string, amount: number, tickets: number) {
  const line = into.find((r) => r.currency === currency);
  if (line) {
    line.amount += amount;
    line.tickets += tickets;
  } else into.push({ currency, amount, tickets });
}

/** The organisers a merchant or point of sale can be given to: just their names, for whoever sets those up. */
router.get("/sales-organisers", allow(["merchants.view", "team.view"]), async (req, res) => {
  const people = await userModel.find({ role: "organiser" }).select("organisation firstName lastName status");
  res.send(people
    .map((o: any) => ({ _id: o._id, name: o.organisation || [o.firstName, o.lastName].filter(Boolean).join(" ") }))
    .sort((a, b) => a.name.localeCompare(b.name)));
});

/** Platform-wide numbers plus one row per organiser. */
router.get("/overview", allow(["organisers.view"]), async (req, res) => {
  const [organisers, eventsCount, [ticketTotals], revenue, perEvent, recentEvents] = await Promise.all([
    userModel.find({ role: "organiser" }).select("-password -salt -reset -passwordSet").sort({ createdAt: -1 }),
    eventModel.countDocuments(),
    ticketModel.aggregate([
      { $match: LIVE_TICKETS },
      { $group: { _id: null, tickets: { $sum: 1 }, paid: { $sum: isPaid }, complimentary: { $sum: isComplimentary }, consumed: { $sum: isConsumed } } },
    ]),
    revenueByCurrency(),
    ticketModel.aggregate([
      { $match: { event: { $ne: null }, ...LIVE_TICKETS } },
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

  const money = showsMoney(req.user!);
  res.send({
    totals: { organisers: organisers.length, pending, events: eventsCount, tickets: t.tickets, paid: t.paid, complimentary: t.complimentary, ...(money && { revenue }), consumed: t.consumed },
    organisers: money ? rows : rows.map(({ revenue: _, ...row }: any) => row),
    recentEvents,
  });
});

router.put("/users/:id", requireRole("admin"), async (req, res) => {
  const id = String(req.params.id);
  const role = req.body?.role;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).send({ errorMessage: tr("User not found") });
  // A member belongs to an organiser, who adds them; an admin cannot make one out of an account.
  const choices = ROLES.filter((r) => r !== "member");
  if (!choices.includes(role)) return res.status(400).send({ errorMessage: tr("Role must be one of {roles}", { roles: choices.join(", ") }) });
  // Rights belong to platform users; an account that becomes something else keeps none.
  const user = await userModel.findByIdAndUpdate(id, { $set: { role }, ...(role !== "platform" && { $unset: { rights: "" } }) }, { new: true });
  if (!user) return res.status(404).send({ errorMessage: tr("User not found") });
  res.send(publicUser(user));
});

/** Whether what was sent would give the account another email or phone number. */
function changesContact(user: any, email: unknown, phoneNumber: any) {
  if (email !== undefined && validEmail(email) !== user.email) return true;
  if (phoneNumber === undefined) return false;
  const had = user.phoneNumber?.phone ? `${user.phoneNumber.countryCode}-${user.phoneNumber.phone}` : "";
  const sent = phoneNumber === null ? "" : `${phoneNumber?.countryCode}-${phoneNumber?.phone}`;
  return had !== sent;
}

/**
 * Corrects an organiser's own details. Only what is sent changes; the password, role and status are not touched.
 * The email is also their username.
 */
router.put("/users/:id/profile", allow(["organisers.manage"]), async (req, res) => {
  const id = String(req.params.id);
  const user: any = mongoose.Types.ObjectId.isValid(id) ? await userModel.findById(id) : null;
  if (!user || roleOf(user) !== "organiser") return res.status(404).send({ errorMessage: tr("Organiser not found") });
  const { organisation, firstName, lastName, email, phoneNumber } = req.body || {};
  // A password is reset through the email or the phone, so changing either is as good as taking the account.
  if (req.user!.role !== "admin" && changesContact(user, email, phoneNumber)) {
    return res.status(403).send({ errorMessage: tr("Only a full admin can change an organiser's email or phone number") });
  }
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

/**
 * Sets an organiser to view only, or back to full access. They keep their login and see all of theirs, and the server
 * refuses everything else they try (middleware/auth). Takes effect on their next request, so no logging out is needed.
 */
router.put("/users/:id/view-only", allow(["organisers.manage"]), async (req, res) => {
  const id = String(req.params.id);
  const user: any = mongoose.Types.ObjectId.isValid(id) ? await userModel.findById(id) : null;
  if (!user) return res.status(404).send({ errorMessage: tr("User not found") });
  if (roleOf(user) !== "organiser") return res.status(400).send({ errorMessage: tr("Only organisers can be set to view only") });
  if (typeof req.body?.viewOnly !== "boolean") return res.status(400).send({ errorMessage: tr("Say whether the account is view only") });
  user.viewOnly = req.body.viewOnly || undefined;
  await user.save();
  res.send({ ...publicUser(user), status: statusOf(user) });
});

/**
 * Full admins may activate or deactivate anyone. A platform user: organisers and their members with that right, and the gate
 * staff or agents they may manage. Never another platform user or an admin.
 */
function maySetStatus(user: AuthUser, target: string) {
  if (user.role === "admin") return true;
  if (target === "organiser" || target === "member") return can(user, "organisers.manage");
  if (target === "staff" || target === "agent") return mayManage(user, target);
  return false;
}

/** Activates, deactivates or reactivates an account. Admin accounts cannot be deactivated, so nobody is locked out. */
router.put("/users/:id/status", allow(["organisers.manage", "team.manage"]), async (req, res) => {
  const id = String(req.params.id);
  const status = req.body?.status;
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).send({ errorMessage: tr("User not found") });
  if (status !== "active" && status !== "deactivated") return res.status(400).send({ errorMessage: tr("Status must be active or deactivated") });
  const user = await userModel.findById(id);
  if (!user) return res.status(404).send({ errorMessage: tr("User not found") });
  if (!maySetStatus(req.user!, roleOf(user))) return res.status(403).send({ errorMessage: tr("You do not have access to this") });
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
router.get("/payments", allow(["payments.view"]), async (req, res, next) => {
  try {
    res.send(await ledgerPage(req.query));
  } catch (err) {
    next(err);
  }
});

/** The ledger under the same filters as a spreadsheet. */
router.get("/payments.csv", allow(["payments.view"]), async (req, res, next) => {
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
router.post("/payments/:refId/verify", allow(["payments.manage"]), async (req, res, next) => {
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
router.post("/payments/:refId/release", allow(["payments.manage"]), async (req, res, next) => {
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
