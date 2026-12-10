import { Router, Request, Response } from "express";
import mongoose from "mongoose";
import { AuthUser, allowOwn, ensureUserAuthorized } from "../middleware/auth";
import type { Right } from "../services/rights";
import { gateBadgeMisses, publicBadgeMisses } from "../middleware/ticketLimits";
import { badgeModel, badgeScanModel } from "../models/badges";
import { eventModel } from "../models/events";
import { seesEveryEvent, ticketScope, workableEventIds } from "../services/access";
import { badgeView, roleByKey, rolesOf, staffIdFrom, tokenFrom } from "../services/badges";
import { readBadgePhoto } from "../services/badgePhotos";
import { formatDateTime } from "../services/format";
import { currentLanguage, currentLocale, msg, tr } from "../services/i18n";

const router = Router();
const gateRoles = allowOwn(["scan"], "organiser", "staff");
const NOT_ASSIGNED = msg("You are not assigned to this event");

async function mayHandle(user: AuthUser, eventId: unknown, ...rights: Right[]) {
  if (seesEveryEvent(user, ...rights)) return true;
  return (await workableEventIds(user)).some((id) => String(id) === String(eventId));
}

/**
 * What anyone who scans a badge with a phone camera may see: whether it is valid, and the name and role
 * on it. No photo, no zones, nothing else.
 */
router.get("/check/:token", publicBadgeMisses, async (req, res) => {
  const token = tokenFrom(String(req.params.token));
  const badge: any = token && (await badgeModel.findOne({ token }));
  if (!badge) return res.status(404).send({ errorMessage: tr("Badge not found") });
  const event: any = await eventModel.findById(badge.event).select("title date location badgeZones");
  res.send({
    valid: badge.status === "active",
    status: badge.status,
    fullName: badge.fullName,
    roleLabel: rolesOf(event).find((r) => r.key === badge.role)?.label || badge.role,
    color: rolesOf(event).find((r) => r.key === badge.role)?.color,
    ink: rolesOf(event).find((r) => r.key === badge.role)?.ink,
    event: event ? { title: event.title, date: event.date, location: event.location } : null,
  });
});

/**
 * Gate scan of a staff badge: what the QR holds, the code alone, or the staff ID typed (for the event the
 * gate is set to). Logged apart from tickets. A badge is not used up: staff come and go.
 */
router.post("/scan", ensureUserAuthorized, gateRoles, gateBadgeMisses, async (req: Request, res: Response) => {
  const chosen = typeof req.query.event === "string" ? req.query.event : undefined;
  if (chosen && !(await ticketScope(req.user!, chosen, "scan"))) return res.status(403).send({ errorMessage: tr(NOT_ASSIGNED), refusal: "not-assigned" });
  const code = String(req.body?.code ?? "");
  // A staff ID is read first: without its dashes a long one (SMF26-SEC-0001) is as long as a badge's code.
  const staffId = staffIdFrom(code);
  const token = staffId ? null : tokenFrom(code);
  let badge: any = null;
  if (token) badge = await badgeModel.findOne({ token });
  else if (staffId && chosen && mongoose.Types.ObjectId.isValid(chosen)) badge = await badgeModel.findOne({ event: chosen, staffId });
  else if (staffId) return res.status(400).send({ errorMessage: tr("Choose the event first to look a badge up by its staff ID") });
  else return res.status(400).send({ errorMessage: tr("That code is not a staff badge"), refusal: "unknown" });
  if (!badge) return res.status(404).send({ errorMessage: tr("Badge not found"), refusal: "unknown" });
  if (!(await mayHandle(req.user!, badge.event, "scan"))) return res.status(403).send({ errorMessage: tr("This badge is not for one of your events"), refusal: "other-event" });

  const event: any = await eventModel.findById(badge.event);
  const log = (result: string) => badgeScanModel.create({ event: badge.event, badge: badge._id, scannedBy: req.user!._id, result });
  const view = badgeView(badge, event);

  if (chosen && String(badge.event) !== chosen) {
    await log("wrong-event");
    const here: any = await eventModel.findById(chosen).select("title");
    return res.status(403).send({ errorMessage: tr("This badge is for {there}, not {here}", { there: event?.title || tr("another event"), here: here?.title || tr("this event") }), refusal: "other-event", badge: view });
  }
  if (badge.status === "revoked") {
    await log("revoked");
    return res.status(409).send({
      errorMessage: [
        badge.revokedAt ? tr("Badge revoked on {when}", { when: formatDateTime(badge.revokedAt, currentLocale()) }) : tr("Badge revoked"),
        badge.revokeReason,
      ].filter(Boolean).join(currentLanguage() === "fr" ? "\u00a0: " : ": "),
      refusal: "revoked",
      badge: view,
    });
  }
  await log("valid");
  res.send({ badge: view, event: { title: event?.title, date: event?.date, location: event?.location } });
});

/** A person's picture for the gate and the organiser: logged in, and only for an event they work on. */
router.get("/:id/photo", ensureUserAuthorized, allowOwn(["scan", "events.manage"], "organiser", "staff"), async (req, res) => {
  const id = String(req.params.id);
  const badge: any = mongoose.Types.ObjectId.isValid(id) ? await badgeModel.findById(id).select("photo event") : null;
  if (!badge?.photo) return res.status(404).send({ errorMessage: tr("No picture") });
  if (!(await mayHandle(req.user!, badge.event, "scan", "events.manage"))) return res.status(403).send({ errorMessage: tr("This badge is not for one of your events") });
  const photo = await readBadgePhoto(badge.photo);
  if (!photo) return res.status(404).send({ errorMessage: tr("No picture") });
  res.setHeader("Content-Type", "image/jpeg");
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.send(photo);
});

export default router;
