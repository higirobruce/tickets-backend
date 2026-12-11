import { randomUUID } from "crypto";
import mongoose from "mongoose";
import { eventModel } from "../models/events";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { LIVE_TICKETS, ticketModel } from "../models/tickets";
// Called through the namespace so tests can make ticket issuing fail on demand.
import * as ticketService from "./tickets";
import { getProvider } from "./providers/registry";
import { ProviderError } from "./providers/types";
import type { StatusResult } from "./providers/types";
import { ownerIsActive } from "./accounts";
import { closedReason } from "./eventTiming";
import { normaliseTransactionId } from "./merchant";
import { paidMerchant } from "./merchantProfiles";
import { emailConfigured, maskedEmail, validEmail } from "./email";
import { hasRoute, routeFor } from "./sms/routes";
import { isMobileIn, mobileHint } from "./sms/countries";
import { msg, requestLanguage, tr } from "./i18n";

export const STALE_PENDING_MINUTES = 30;
/** An ISSUING record untouched this long is assumed orphaned by a crash and may be reclaimed. */
export const ISSUING_RECLAIM_MINUTES = 2;
/** A stale Lumicash payment is re-verified at most this often... */
export const STALE_VERIFY_INTERVAL_MINUTES = 10;
/** ...and at most this many per sweep, so one sweep cannot hammer the provider. */
export const STALE_VERIFY_BATCH = 3;

/** Rethrows anything a provider call throws as a ProviderError, so routes can tell upstream faults from ours. */
export async function callProvider<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw err instanceof ProviderError ? err : new ProviderError(`${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Atomically takes `quantity` seats on a package. Returns the number left when it cannot.
 * Packages without a capacity, or without an id, are unlimited.
 */
export async function reserveCapacity(eventId: any, packageId: any, quantity: number) {
  if (!eventId || !packageId || !mongoose.Types.ObjectId.isValid(String(packageId))) return { ok: true as const };
  const event = await eventModel.findOne({ _id: eventId, "packages._id": packageId }).select("packages");
  const pkg: any = event?.packages?.find((p: any) => String(p._id) === String(packageId));
  if (!pkg || typeof pkg.capacity !== "number") return { ok: true as const };

  const taken = await eventModel.updateOne(
    { _id: eventId, packages: { $elemMatch: { _id: packageId, sold: { $lte: pkg.capacity - quantity } } } },
    { $inc: { "packages.$.sold": quantity } }
  );
  if (taken.modifiedCount === 1) return { ok: true as const };
  const fresh = await eventModel.findOne({ _id: eventId, "packages._id": packageId }).select("packages");
  const now: any = fresh?.packages?.find((p: any) => String(p._id) === String(packageId));
  return { ok: false as const, remaining: Math.max(0, (now?.capacity ?? 0) - (now?.sold ?? 0)) };
}

/**
 * Nothing counts the seats of a package without a limit, so they are counted when it is given one: the
 * tickets issued and the payments still waiting for theirs. Sets `sold` on those stored packages of `event`
 * (not saved here) and returns the waiting payments, for `holdSeats` once the limit is saved.
 */
export async function countNewLimits(event: any, incoming: any[]): Promise<string[]> {
  const given = new Set(
    incoming.filter((p) => p?._id && p.capacity !== undefined && p.capacity !== null && p.capacity !== "").map((p) => String(p._id))
  );
  const holding: string[] = [];
  // An abandoned prompt is left out: the sweep would expire it. Merchant and Lumicash ones may still be paid.
  const cutoff = new Date(Date.now() - STALE_PENDING_MINUTES * 60 * 1000);
  for (const pkg of event.packages) {
    if (typeof pkg.capacity === "number" || !given.has(String(pkg._id))) continue;
    const waiting = await paymentModel
      .find({
        event: event._id,
        "ticketPackage._id": pkg._id,
        $or: [
          { status: PaymentStatuses.issuing },
          { status: PaymentStatuses.pending, $or: [{ provider: { $in: ["merchant", "lumicash"] } }, { createdAt: { $gte: cutoff } }] },
        ],
      })
      .select("refId quantity");
    const refIds = waiting.map((p) => p.refId);
    // A payment part-way through issuing counts by its quantity, so its tickets are not counted as well.
    const issued = await ticketModel.countDocuments({ event: event._id, "ticketPackage._id": pkg._id, momoRef: { $nin: refIds }, ...LIVE_TICKETS });
    pkg.sold = waiting.reduce((sum, p) => sum + (p.quantity || 1), issued);
    holding.push(...refIds);
  }
  return holding;
}

/** Marks waiting payments as holding seats, so failing gives them back and succeeding does not take them twice. */
export async function holdSeats(refIds: string[]) {
  if (!refIds.length) return;
  await paymentModel.updateMany(
    { refId: { $in: refIds }, status: { $in: [PaymentStatuses.pending, PaymentStatuses.issuing] } },
    { $set: { reserved: true } }
  );
}

/** Claims the reservation flag first, so concurrent releases of one payment free its seats only once. */
export async function releaseReservation(payment: any) {
  const claimed = await paymentModel.updateOne({ _id: payment._id, reserved: true }, { $set: { reserved: false } });
  if (claimed.modifiedCount !== 1) return;
  await giveBackSeats(payment.event, payment.ticketPackage?._id, payment.quantity);
}

async function giveBackSeats(eventId: unknown, packageId: unknown, quantity: number) {
  if (!eventId || !packageId) return;
  await eventModel.updateOne({ _id: eventId, "packages._id": packageId }, { $inc: { "packages.$.sold": -quantity } });
}

/**
 * Frees seats held by payments that never completed. MoMo/mock expiry is cheap and runs inline.
 * Lumicash verification can take several provider round trips, so by default it runs in the
 * background and never delays the request that triggered the sweep; tests pass awaitVerify.
 */
export async function releaseStalePayments({ awaitVerify = false }: { awaitVerify?: boolean } = {}) {
  const cutoff = new Date(Date.now() - STALE_PENDING_MINUTES * 60 * 1000);
  const stale = await paymentModel
    // Merchant payments wait for a person, however long that takes.
    .find({ status: PaymentStatuses.pending, reserved: true, provider: { $ne: "merchant" }, createdAt: { $lt: cutoff } })
    .sort({ _id: 1 });
  const verifyCutoff = new Date(Date.now() - STALE_VERIFY_INTERVAL_MINUTES * 60 * 1000);
  const toVerify = stale
    .filter((p) => p.provider === "lumicash" && !(p.lastVerifiedAt && p.lastVerifiedAt >= verifyCutoff))
    .sort((a, b) => (a.lastVerifiedAt?.getTime() ?? 0) - (b.lastVerifiedAt?.getTime() ?? 0))
    .slice(0, STALE_VERIFY_BATCH);

  let released = 0;
  for (const payment of stale) {
    if (payment.provider === "lumicash") continue;
    if (await expireAndRelease(payment)) released++;
  }

  const verifying = verifyStaleLumicash(toVerify, verifyCutoff);
  if (awaitVerify) return released + (await verifying);
  verifying.catch(() => console.error("Background Lumicash stale verification failed"));
  return released;
}

/** Conditional, so a payment that settled meanwhile is neither expired nor released. */
async function expireAndRelease(payment: any) {
  const expired = await paymentModel.updateOne(
    { _id: payment._id, status: PaymentStatuses.pending },
    { $set: { status: PaymentStatuses.expired } }
  );
  if (expired.modifiedCount !== 1) return false;
  await releaseReservation(payment);
  return true;
}

/**
 * A Lumicash cashout is synchronous, so a stale pending one may already have debited the wallet.
 * Only a verify that says failed lets it expire; one that says successful issues the tickets;
 * anything else leaves it for an admin to resolve. Returns how many were expired.
 */
async function verifyStaleLumicash(payments: any[], verifyCutoff: Date) {
  let released = 0;
  for (const payment of payments) {
    try {
      const outcome = await verifyStale(payment, verifyCutoff);
      if (outcome === "failed" && (await expireAndRelease(payment))) released++;
    } catch {
      console.error(`Stale verification failed for refId ${payment.refId}`);
    }
  }
  return released;
}

/** Stamping lastVerifiedAt first means concurrent sweeps never verify the same payment twice. */
async function verifyStale(payment: any, verifyCutoff: Date) {
  const provider = getProvider("lumicash");
  if (!provider) return "pending";
  const stamped = await paymentModel.updateOne(
    { _id: payment._id, $or: [{ lastVerifiedAt: null }, { lastVerifiedAt: { $lt: verifyCutoff } }] },
    { $set: { lastVerifiedAt: new Date() } }
  );
  if (stamped.modifiedCount !== 1) return "pending";
  let result: StatusResult;
  try {
    result = await provider.status(payment);
  } catch {
    return "pending";
  }
  // The wallet was debited: settle so the buyer gets tickets rather than waiting on an admin.
  if (result.outcome === "successful") await settlePayment(payment, result);
  return result.outcome;
}

export async function successfulResponse(payment: any) {
  const tickets = await ticketModel.find({ _id: { $in: payment.tickets || [] } });
  return { ...(payment.momoPayload || {}), status: "SUCCESSFUL", tickets, sentTo: maskedPhone(payment.ticketPhone ?? payment.phone), ...emailedTo(payment.buyer) };
}

/** Where the buyer's email copy went, hidden the same way as the phone; nothing when no email will be sent. */
function emailedTo(buyer?: { email?: string | null } | null) {
  const to = emailConfigured() ? maskedEmail(buyer?.email) : undefined;
  return to ? { emailedTo: to } : {};
}

/** A phone number with its middle hidden, for telling a buyer where their tickets went: "+257 79••••11". */
export function maskedPhone(phone?: string | null) {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (digits.length < 8) return undefined;
  // The country code is the one of a country we text to, otherwise whatever precedes the last 8 digits.
  const code = routeFor(digits)?.countryCode ?? digits.slice(0, -8);
  const local = digits.slice(code.length);
  if (local.length < 6) return undefined;
  return `+${code} ${local.slice(0, 2)}••••${local.slice(-2)}`;
}

/**
 * Applies a provider's normalised status to a payment record.
 * A successful outcome claims the record atomically so tickets are issued exactly once,
 * whether the status came from the buyer polling or from the provider's callback.
 * Returns the body to send to a client; its `status` strings are the client contract.
 */
export async function settlePayment(payment: any, result: StatusResult): Promise<{ code: number; body: any }> {
  const refId = payment.refId;
  const raw = result.raw || {};

  if (result.outcome === "failed") {
    // Only a pending payment can fail: a paid, issuing, failed or expired one keeps its first outcome.
    const marked = await paymentModel.updateOne(
      { refId, status: PaymentStatuses.pending },
      { $set: { momoPayload: raw, status: PaymentStatuses.failed } }
    );
    if (marked.modifiedCount === 1) await releaseReservation(payment);
    return { code: 200, body: { ...raw, status: "FAILED", reason: result.reason } };
  }

  if (result.outcome === "pending") {
    await paymentModel.updateOne({ refId }, { $set: { momoPayload: raw } });
    return { code: 200, body: { ...raw, status: "PENDING" } };
  }

  const claimed = await paymentModel.findOneAndUpdate(
    { refId, status: { $nin: [PaymentStatuses.successful, PaymentStatuses.issuing, PaymentStatuses.reversed] } },
    { $set: { status: PaymentStatuses.issuing, momoPayload: raw } },
    { returnDocument: "after" }
  );
  if (!claimed) {
    const current = await paymentModel.findOne({ refId });
    if (current?.status === PaymentStatuses.successful) return { code: 200, body: await successfulResponse(current) };
    return { code: 200, body: { ...raw, status: "PENDING" } };
  }

  await retakeReleasedSeats(claimed);

  const phone = result.payerPhone ?? claimed.phone ?? undefined;
  // Revenue is summed over tickets, so each one carries its share of the payment rather than the whole.
  const paid = Number.isFinite(result.amount) ? result.amount : claimed.amount ?? undefined;
  const share = paid === undefined || paid === null ? undefined : paid / claimed.quantity;
  try {
    // A crash mid-issue leaves some tickets behind; reuse them so a retry never issues twice.
    const existing = await ticketModel.find({ momoRef: refId }).sort({ createdAt: 1, _id: 1 });
    const shortfall = Math.max(0, claimed.quantity - existing.length);
    const created = shortfall === 0 ? [] : await ticketService.issueTickets({
      quantity: shortfall,
      ticketPackage: claimed.ticketPackage,
      event: claimed.event,
      momoPayload: raw,
      momoRef: refId,
      // The SMS go to the number the buyer chose for them; the payment itself stays with whoever paid.
      phone: claimed.ticketPhone ?? phone,
      buyer: claimed.buyer,
      language: claimed.language,
      payment: {
        provider: claimed.provider,
        ref: result.providerRef,
        // Never NaN: Mongoose rejects it, which would leave a paid buyer without tickets.
        amount: share,
        currency: result.currency ?? claimed.currency ?? undefined,
        phone,
      },
    });
    const tickets = [...existing, ...created];
    claimed.tickets = tickets.map((t) => t._id);
    claimed.status = PaymentStatuses.successful;
    claimed.providerRef = result.providerRef;
    claimed.issueError = undefined;
    await claimed.save();
    return { code: 200, body: { ...raw, status: "SUCCESSFUL", tickets, sentTo: maskedPhone(claimed.ticketPhone ?? claimed.phone), ...emailedTo(claimed.buyer) } };
  } catch (err) {
    await paymentModel.updateOne({ refId }, { $set: { status: PaymentStatuses.pending, issueError: `${err}` } });
    return { code: 500, body: { errorMessage: tr("Payment succeeded but ticket issue failed: {error}", { error: `${err}` }), refId } };
  }
}

/**
 * A payment that expired or failed gave its seats back. If the provider later says it was paid,
 * the buyer still gets tickets, so the seats are taken again even past capacity (money first).
 */
async function retakeReleasedSeats(claimed: any) {
  const packageId = claimed.ticketPackage?._id;
  if (claimed.reserved || !claimed.event || !packageId) return;
  const hasCapacity = await eventModel.exists({
    _id: claimed.event,
    packages: { $elemMatch: { _id: packageId, capacity: { $type: "number" } } },
  });
  if (!hasCapacity) return;
  const flagged = await paymentModel.updateOne({ _id: claimed._id, reserved: false }, { $set: { reserved: true } });
  if (flagged.modifiedCount !== 1) return;
  claimed.reserved = true;
  await eventModel.updateOne(
    { _id: claimed.event, "packages._id": packageId },
    { $inc: { "packages.$.sold": claimed.quantity } }
  );
  console.warn(`Late success re-took released seats for refId ${claimed.refId}`);
}

/** The most tickets one order may hold. Each gets its own SMS and its own link. */
export const MAX_QUANTITY = 10;

/** Whole tickets only, at least one and at most MAX_QUANTITY, whatever the client sent. */
export function normaliseQuantity(q: unknown): number {
  const n = Math.floor(Number(q));
  if (Number.isNaN(n)) return 1;
  return Math.min(MAX_QUANTITY, Math.max(1, n));
}

export interface StartRequest {
  provider: string;
  eventId: string;
  packageId: string;
  quantity: unknown;
  phone: string;
  /** Another number for the tickets' SMS than the one that pays, in the same form as `phone`. */
  ticketPhone?: unknown;
  /** The country code of `ticketPhone` when it is not the payment method's own country (it needs an SMS route). */
  ticketCountry?: unknown;
  buyer?: { name?: string; email?: string };
  /** Merchant code payments only: the transaction ID, and which merchant was paid (optional while there is one). */
  transactionId?: unknown;
  merchantId?: unknown;
  /** Set by the agent route, never by a buyer's request. */
  direct?: boolean;
}

const MERCHANT_WAITING_LIMIT = 3;
const USED_ID = msg("This transaction ID has already been used");

const badRequest = (errorMessage: string) => ({ code: 400, body: { errorMessage } });

/**
 * Starts a payment for a package of a stored event. The amount is always the stored
 * price times the quantity, so a client can never choose what it pays.
 */
export async function startPayment(r: StartRequest): Promise<{ code: number; body: any }> {
  const provider = getProvider(String(r.provider));
  if (!provider) return badRequest(tr("Payment method {method} is not available", { method: String(r.provider) }));

  const event = mongoose.Types.ObjectId.isValid(String(r.eventId)) ? await eventModel.findById(String(r.eventId)) : null;
  const pkgDoc: any = event?.packages?.find((p: any) => String(p._id) === String(r.packageId));
  if (!event || !pkgDoc || typeof pkgDoc.price !== "number") return badRequest(tr("Choose a ticket package"));
  const pkg = pkgDoc.toObject();
  // Legacy events have no `published` field and count as published.
  if (event.published === false || !(await ownerIsActive(event.owner))) return badRequest(tr("This event is not on sale"));
  const closed = closedReason(event);
  if (closed) return badRequest(closed);
  if (pkg.soldOut) return { code: 409, body: { errorMessage: tr("{title} is sold out", { title: pkg.title }) } };
  const currency = String(pkg.currency || "");
  if (provider.currencies.length && !provider.currencies.includes(currency)) {
    return badRequest(tr("{provider} cannot take {currency}", { provider: tr(provider.label), currency }));
  }

  let phone: string | undefined;
  if (provider.phone) {
    // Validated exactly as sent: the client owns formatting, so anything else is a client bug to surface.
    if (typeof r.phone !== "string" || !new RegExp(provider.phone.pattern).test(r.phone)) {
      return badRequest(tr(provider.phone.hint));
    }
    phone = provider.phone.countryCode + r.phone;
  }

  // The tickets may go to someone else's phone: the one that pays is only asked to pay.
  // The address for the buyer's copy: checked here too, since a form can be bypassed and a bad one would fail silently.
  let buyerEmail: string | undefined;
  if (r.buyer?.email !== undefined && r.buyer?.email !== null && String(r.buyer.email).trim() !== "") {
    buyerEmail = validEmail(r.buyer.email) ?? undefined;
    if (!buyerEmail) return badRequest(tr("That email address does not look right."));
  }
  let ticketPhone: string | undefined;
  if (r.ticketPhone !== undefined && r.ticketPhone !== null && r.ticketPhone !== "") {
    if (!provider.phone || typeof r.ticketPhone !== "string") {
      return badRequest(tr("Number for the tickets: {hint}", { hint: tr(provider.phone?.hint ?? msg("not accepted")) }));
    }
    const country = r.ticketCountry === undefined || r.ticketCountry === null || r.ticketCountry === "" ? provider.phone.countryCode : String(r.ticketCountry);
    if (country === provider.phone.countryCode) {
      if (!new RegExp(provider.phone.pattern).test(r.ticketPhone)) return badRequest(tr("Number for the tickets: {hint}", { hint: tr(provider.phone.hint) }));
    } else {
      // Another country: only one we can text, and only a mobile number of that country.
      if (!hasRoute(country)) return badRequest(tr("We cannot send tickets by SMS to +{country} numbers yet", { country }));
      if (!isMobileIn(country, r.ticketPhone)) return badRequest(tr("Number for the tickets (+{country}): {hint}", { country, hint: tr(mobileHint(country)) }));
    }
    const other = country + r.ticketPhone;
    if (other !== phone) ticketPhone = other;
  }

  const quantity = normaliseQuantity(r.quantity);

  let transactionId: string | null = null;
  let merchant: Awaited<ReturnType<typeof paidMerchant>> = null;
  if (provider.id === "merchant") {
    merchant = await paidMerchant(r.merchantId, event.owner);
    if (!merchant) return badRequest(tr("Choose the merchant code that was paid"));
    transactionId = normaliseTransactionId(r.transactionId);
    if (!transactionId) return badRequest(tr("Enter the transaction ID from your payment message"));
    if (await paymentModel.exists({ claimedTransactionId: transactionId })) return { code: 409, body: { errorMessage: tr(USED_ID) } };
    // Each waiting payment holds seats, so one phone cannot pile them up.
    const waiting = await paymentModel.countDocuments({ provider: "merchant", status: PaymentStatuses.pending, event: event._id, phone });
    if (!r.direct && waiting >= MERCHANT_WAITING_LIMIT) {
      return { code: 429, body: { errorMessage: tr("You already have payments waiting for confirmation for this event") } };
    }
  }

  await releaseStalePayments();
  const reservation = await reserveCapacity(event._id, pkg._id, quantity);
  if (!reservation.ok) {
    return {
      code: 409,
      body: {
        errorMessage: reservation.remaining
          ? tr("Only {count} left for {title}", { count: reservation.remaining, title: pkg.title })
          : tr("{title} is sold out", { title: pkg.title }),
        remaining: reservation.remaining,
      },
    };
  }

  const refId = randomUUID();
  const amount = pkg.price * quantity;
  const description = tr("{quantity} x {package} for {event}", { quantity, package: pkg.title, event: event.title });
  let payment;
  try {
    payment = await paymentModel.create({
      refId,
      provider: provider.id,
      amount,
      currency,
      phone,
      ticketPhone,
      event: event._id,
      ticketPackage: pkg,
      quantity,
      reserved: typeof pkg.capacity === "number",
      buyer: r.buyer ? { name: r.buyer.name, email: buyerEmail } : undefined,
      language: r.direct ? undefined : requestLanguage(), // an agent's language is not the buyer's
      payload: { description },
      ...(transactionId ? { merchant: merchant!, transactionId, claimedTransactionId: transactionId, direct: Boolean(r.direct) } : {}),
    });
  } catch (err: any) {
    // The seats go back if the record could not be written, such as an ID entered twice at once.
    if (typeof pkg.capacity === "number") await giveBackSeats(event._id, pkg._id, quantity);
    if (err?.code === 11000 && err?.keyPattern?.claimedTransactionId) return { code: 409, body: { errorMessage: tr(USED_ID) } };
    throw err;
  }

  const result = await callProvider(() => provider.start({ refId, amount, currency, phone, description }));
  if (result.outcome === "pending") {
    await paymentModel.updateOne({ refId }, { $set: { momoPayload: result.raw } });
    return { code: 202, body: { refId, status: "PENDING", ...(provider.id === "mock" ? { mock: true } : {}) } };
  }
  const settled = await settlePayment(payment, result);
  if (settled.code >= 500) return { code: settled.code, body: { refId, ...settled.body } };
  return { code: result.outcome === "failed" ? 402 : 200, body: { refId, ...settled.body } };
}

/**
 * Re-reads a payment's state from its provider and applies it. A provider failure is
 * thrown as a ProviderError, which callers map to 502.
 */
export async function checkPayment(refId: string): Promise<{ code: number; body: any }> {
  const payment = await paymentModel.findOne({ refId: String(refId) });
  if (!payment) return { code: 404, body: { errorMessage: tr("Unknown payment reference") } };
  if (payment.status === PaymentStatuses.successful) {
    return { code: 200, body: await successfulResponse(payment) };
  }
  // Told as a failure, which is how any page that asks about it already knows to stop.
  if (payment.status === PaymentStatuses.reversed) return { code: 200, body: { status: "FAILED", reason: tr("This payment was reversed") } };
  if (payment.status === PaymentStatuses.issuing) {
    // An issuer that crashed mid-issue leaves ISSUING behind; after a grace period anyone may take over.
    const cutoff = new Date(Date.now() - ISSUING_RECLAIM_MINUTES * 60 * 1000);
    const reclaimed = await paymentModel.updateOne(
      { refId: payment.refId, status: PaymentStatuses.issuing, updatedAt: { $lt: cutoff } },
      { $set: { status: PaymentStatuses.pending } }
    );
    if (reclaimed.modifiedCount !== 1) {
      return { code: 200, body: { ...(payment.momoPayload || {}), status: "PENDING" } };
    }
    console.warn(`Reclaimed a stuck ISSUING payment, refId ${payment.refId}`);
    payment.status = PaymentStatuses.pending;
  }
  const provider = getProvider(payment.provider);
  if (!provider) return { code: 409, body: { errorMessage: tr("Payment method no longer available") } };
  return settlePayment(payment, await callProvider(() => provider.status(payment)));
}
