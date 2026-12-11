import { Router, Request, Response } from "express";
import mongoose from "mongoose";
import QRCode from "qrcode";
import multer from "multer";
import { ensureUserAuthorized } from "../middleware/auth";
import { badgeModel, badgeScanModel } from "../models/badges";
import { eventModel } from "../models/events";
import { userModel } from "../models/users";
import { loadManagedEvent } from "../services/managedEvent";
import {
  BADGE_ROLES, badgeLink, badgeView, cleanName, cleanOrganisation, cleanZones, createBadge, newBadgeToken, nextStaffId,
  prefixFor, roleOf, rolesOf, zonesOf,
} from "../services/badges";
import { MAX_ROLES, MAX_ROLE_LABEL, ROLE_COLORS, mergeRoles, planRoles, saveRoles } from "../services/badgeRoles";
import { findEvent } from "../controllers/controllerEvents";
import { canManageEvent } from "../services/access";
import { MAX_IMPORT_ROWS, planImport } from "../services/badgeImport";
import { MAX_PHOTO_BYTES, deleteBadgePhoto, saveBadgePhoto } from "../services/badgePhotos";
import { renderBadges } from "../services/badgePdf";
import { contains, pageOf, searchText } from "../services/paging";
import { formatDay } from "../services/format";
import { PosterError } from "../services/uploads";
import { currentLocale, msg, tr } from "../services/i18n";

/** Staff badges of one event. Mounted at /events/:id, so only that event's organiser and admins reach them. */
const router = Router({ mergeParams: true });

const NOT_FOUND = msg("Badge not found");
const MAX_PDF_BADGES = 500;
const guard = [ensureUserAuthorized];

/** The badge in :badgeId when it belongs to the event in the address. */
async function loadBadge(req: Request, res: Response, event: any) {
  const id = String(req.params.badgeId);
  const badge = mongoose.Types.ObjectId.isValid(id) ? await badgeModel.findOne({ _id: id, event: event._id }) : null;
  if (!badge) res.status(404).send({ errorMessage: tr(NOT_FOUND) });
  return badge;
}

/** Counts of badges by role and status, for the header of the page. */
async function counts(event: any) {
  const rows = await badgeModel.aggregate([{ $match: { event: event._id } }, { $group: { _id: { role: "$role", status: "$status" }, n: { $sum: 1 } } }]);
  const by: Record<string, { active: number; revoked: number }> = {};
  for (const role of rolesOf(event)) by[role.key] = { active: 0, revoked: 0 };
  for (const r of rows) if (by[r._id.role]) by[r._id.role][r._id.status as "active" | "revoked"] = r.n;
  return by;
}

const setup = async (event: any) => ({
  event: { title: event.title, slug: event.slug, date: event.date, location: event.location },
  prefix: event.badgePrefix || prefixFor(event),
  roles: rolesOf(event),
  defaults: Object.fromEntries(BADGE_ROLES.map((r) => [r.key, r.zones])),
  counts: await counts(event),
  /** Whether the organiser has made the list their own, and what they may choose from. */
  custom: Array.isArray(event.badgeRoles) && event.badgeRoles.length > 0,
  limits: { roles: MAX_ROLES, label: MAX_ROLE_LABEL, colors: ROLE_COLORS },
});

router.get("/badge-setup", ...guard, async (req, res) => {
  const event = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  res.send(await setup(event));
});

/** The organiser's zones for each role. A role left out keeps what it had. */
router.put("/badge-zones", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const given = req.body?.zones;
  if (!given || typeof given !== "object" || Array.isArray(given)) return res.status(400).send({ errorMessage: tr("Send the zones for each role") });
  const next: Record<string, string[]> = { ...(event.badgeZones || {}) };
  const own = rolesOf(event);
  for (const [key, value] of Object.entries(given)) {
    const zones = cleanZones(value);
    if (!own.some((r) => r.key === key) || !zones) return res.status(400).send({ errorMessage: tr("\"{key}\" is not a role, or its zones are not a list", { key }) });
    next[key] = zones;
  }
  if (event.badgeRoles?.length) await saveRoles(event, own.map((r) => ({ ...r, zones: next[r.key] ?? r.zones })));
  else {
    event.badgeZones = next;
    event.markModified("badgeZones");
    await event.save();
  }
  res.send(await setup(event));
});

/** The event's whole list of roles: names, codes, colours and zones. A role with badges cannot be left out. */
router.put("/badge-roles", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const plan = await planRoles(event, req.body?.roles);
  if ("error" in plan) return res.status(400).send({ errorMessage: plan.error });
  await saveRoles(event, plan.roles);
  res.send(await setup(event));
});

/** Brings the roles of another event the caller manages into this one. Nothing here is taken away. */
router.post("/badge-roles/copy", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const from: any = typeof req.body?.from === "string" ? await findEvent(req.body.from) : null;
  if (!from) return res.status(404).send({ errorMessage: tr("Event not found") });
  if (String(from._id) === String(event._id)) return res.status(400).send({ errorMessage: tr("Choose another event to copy from") });
  if (!canManageEvent(req.user!, from, "events.manage")) return res.status(403).send({ errorMessage: tr("You do not manage this event") });
  const merged = mergeRoles(event, from);
  if ("error" in merged) return res.status(400).send({ errorMessage: merged.error });
  await saveRoles(event, merged.roles);
  res.send(await setup(event));
});

/** Adds one person. */
router.post("/badges", ...guard, async (req, res) => {
  const event = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const fullName = cleanName(req.body?.fullName);
  if (!fullName) return res.status(400).send({ errorMessage: tr("Enter the person's full name") });
  if (!roleOf(event, req.body?.role)) return res.status(400).send({ errorMessage: tr("Choose a role: {roles}", { roles: rolesOf(event).map((r) => tr(r.label)).join(", ") }) });
  const zones = req.body?.zones == null ? null : cleanZones(req.body.zones);
  if (req.body?.zones != null && !zones) return res.status(400).send({ errorMessage: tr("Zones must be a list") });
  const badge = await createBadge(event, { fullName, role: req.body.role, organisation: req.body.organisation, zones }, req.user!._id);
  res.status(201).send(badgeView(badge, event));
});

/**
 * Reads a CSV of staff. With `dryRun` it only says what each row would do; otherwise it makes the badges
 * for the rows that are fine and lists the ones it skipped.
 */
router.post("/badges/import", ...guard, async (req, res) => {
  const event = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  if (typeof req.body?.csv !== "string") return res.status(400).send({ errorMessage: tr("Send the file's text as csv") });
  const plan = await planImport(event._id, req.body.csv, rolesOf(event));
  if (plan.problem) return res.status(400).send({ errorMessage: plan.problem });
  const ok = plan.rows.filter((r) => !r.error);
  if (req.body.dryRun) return res.send({ ...plan, valid: ok.length, errors: plan.rows.length - ok.length, max: MAX_IMPORT_ROWS });
  if (!ok.length) return res.status(400).send({ errorMessage: tr("No row in the file can be imported") });
  const fresh = await eventModel.findById(event._id);
  for (const row of ok) await createBadge(fresh, { fullName: row.fullName, role: row.role!, organisation: row.organisation }, req.user!._id);
  res.status(201).send({ ...plan, created: ok.length, skipped: plan.rows.length - ok.length });
});

/** One page of the event's badges, newest first, with the last time each was scanned. */
router.get("/badges", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const filter: any = { event: event._id };
  if (roleOf(event, req.query.role)) filter.role = req.query.role;
  if (req.query.status === "active" || req.query.status === "revoked") filter.status = req.query.status;
  const text = searchText(req.query.q);
  if (text) filter.$or = [{ fullName: contains(text) }, { staffId: contains(text) }, { organisation: contains(text) }];
  const total = await badgeModel.countDocuments(filter);
  const { size, pages, page, skip } = pageOf(req.query, total);
  const badges = await badgeModel.find(filter).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(size);
  const scans = await badgeScanModel.aggregate([
    { $match: { badge: { $in: badges.map((b) => b._id) } } },
    { $group: { _id: "$badge", count: { $sum: 1 }, last: { $max: "$at" } } },
  ]);
  const scanOf = new Map(scans.map((s) => [String(s._id), s]));
  res.send({
    badges: badges.map((b) => badgeView(b, event, { scans: scanOf.get(String(b._id))?.count || 0, lastScan: scanOf.get(String(b._id))?.last })),
    total, page, pages, size,
  });
});

/** The scans of this event's badges, newest first. Kept apart from ticket scans. */
router.get("/badges/scans", ...guard, async (req, res) => {
  const event = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const total = await badgeScanModel.countDocuments({ event: event._id });
  const { size, pages, page, skip } = pageOf(req.query, total);
  const scans = await badgeScanModel.find({ event: event._id }).sort({ at: -1, _id: -1 }).skip(skip).limit(size);
  const [badges, people] = await Promise.all([
    badgeModel.find({ _id: { $in: scans.map((s) => s.badge) } }).select("fullName staffId role"),
    userModel.find({ _id: { $in: scans.map((s) => s.scannedBy).filter(Boolean) } }).select("firstName lastName email"),
  ]);
  const badgeOf = new Map(badges.map((b: any) => [String(b._id), b]));
  const personOf = new Map(people.map((p: any) => [String(p._id), [p.firstName, p.lastName].filter(Boolean).join(" ") || p.email]));
  res.send({
    scans: scans.map((s: any) => {
      const b: any = badgeOf.get(String(s.badge));
      return { _id: s._id, at: s.at, result: s.result, name: b?.fullName, staffId: b?.staffId, roleLabel: roleOf(event, b?.role)?.label, by: personOf.get(String(s.scannedBy)) };
    }),
    total, page, pages, size,
  });
});

/** Print-ready badges as a PDF: all active ones, or those chosen by `ids`, `role`, `q`. */
router.post("/badges/pdf", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const layout = req.body?.layout === "sheet" ? "sheet" : "single";
  const filter: any = { event: event._id, status: req.body?.includeRevoked ? { $in: ["active", "revoked"] } : "active" };
  if (Array.isArray(req.body?.ids) && req.body.ids.length) filter._id = { $in: req.body.ids.filter((id: unknown) => mongoose.Types.ObjectId.isValid(String(id))) };
  if (roleOf(event, req.body?.role)) filter.role = req.body.role;
  const text = searchText(req.body?.q);
  if (text) filter.$or = [{ fullName: contains(text) }, { staffId: contains(text) }, { organisation: contains(text) }];
  const badges = await badgeModel.find(filter).sort({ role: 1, createdAt: 1, _id: 1 }).limit(MAX_PDF_BADGES + 1);
  if (!badges.length) return res.status(400).send({ errorMessage: tr("There are no badges to print") });
  if (badges.length > MAX_PDF_BADGES) return res.status(400).send({ errorMessage: tr("Print up to {max} badges at a time: choose a role or search", { max: MAX_PDF_BADGES }) });
  const roles = rolesOf(event);
  const art = badges.map((b: any) => {
    const role = roles.find((r) => r.key === b.role)!;
    return {
      eventTitle: event.title, day: formatDay(event.date, currentLocale()), venue: event.location, name: b.fullName, organisation: b.organisation,
      zones: zonesOf(b, event), roleLabel: role.label, color: role.color, ink: role.ink, staffId: b.staffId, link: badgeLink(b.token), photo: b.photo,
    };
  });
  try {
    const pdf = await renderBadges(art, layout, tr("{title} staff badges", { title: event.title }));
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${event.slug || "event"}-badges-${layout}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error("Badge PDF failed:", err);
    res.status(500).send({ errorMessage: tr("The badges could not be made. Try again") });
  }
});

/** What the badge's QR holds and the picture of it, for the on-screen preview. */
router.get("/badges/:badgeId/preview", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  const link = badgeLink(badge.token);
  res.send({ ...badgeView(badge, event), link, qr: await QRCode.toDataURL(link, { margin: 1, width: 240, errorCorrectionLevel: "M" }), event: { title: event.title, date: event.date, location: event.location } });
});

/** Changes a person's details. A new role means a new badge, so the old QR stops working. */
router.put("/badges/:badgeId", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  if (req.body?.fullName !== undefined) {
    const name = cleanName(req.body.fullName);
    if (!name) return res.status(400).send({ errorMessage: tr("Enter the person's full name") });
    badge.fullName = name;
  }
  if (req.body?.organisation !== undefined) badge.organisation = cleanOrganisation(req.body.organisation);
  if (req.body?.zones !== undefined) {
    const zones = req.body.zones === null ? [] : cleanZones(req.body.zones);
    if (!zones) return res.status(400).send({ errorMessage: tr("Zones must be a list") });
    badge.zones = zones.length ? zones : (undefined as any);
  }
  let replaced = false;
  if (req.body?.role !== undefined && req.body.role !== badge.role) {
    const role = roleOf(event, req.body.role);
    if (!role) return res.status(400).send({ errorMessage: tr("Choose a role from the list") });
    badge.role = role.key;
    badge.staffId = await nextStaffId(event, role);
    badge.token = newBadgeToken();
    badge.reissuedAt = new Date();
    replaced = true;
  }
  await badge.save();
  res.send(badgeView(badge, event, { replaced }));
});

/** The person's picture, cropped square. It is kept privately. */
const receive = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO_BYTES, files: 1, fields: 0 } }).single("photo");
router.post("/badges/:badgeId/photo", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  receive(req, res, async (err: unknown) => {
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") return res.status(413).send({ errorMessage: tr("Choose a picture under 8 MB") });
    if (err || !req.file) return res.status(400).send({ errorMessage: tr("Choose one picture to upload") });
    try {
      const name = await saveBadgePhoto(req.file.buffer);
      const old = badge.photo;
      badge.photo = name;
      await badge.save();
      await deleteBadgePhoto(old);
      res.status(201).send(badgeView(badge, event));
    } catch (error) {
      if (error instanceof PosterError) return res.status(400).send({ errorMessage: tr(error.message) });
      console.error("Badge photo failed:", error);
      res.status(500).send({ errorMessage: tr("The picture could not be saved. Try again") });
    }
  });
});

router.delete("/badges/:badgeId/photo", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  await deleteBadgePhoto(badge.photo);
  badge.photo = undefined;
  await badge.save();
  res.send(badgeView(badge, event));
});

/** A lost or withdrawn badge: from now on its QR fails at the gate, and says why. */
router.post("/badges/:badgeId/revoke", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  if (badge.status !== "revoked") {
    badge.status = "revoked";
    badge.revokedAt = new Date();
    badge.revokedBy = new mongoose.Types.ObjectId(req.user!._id);
    badge.revokeReason = String(req.body?.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || undefined;
    await badge.save();
  }
  res.send(badgeView(badge, event));
});

/** Takes a revocation back, for one made by mistake. */
router.post("/badges/:badgeId/restore", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  badge.status = "active";
  badge.revokedAt = undefined;
  badge.revokedBy = undefined;
  badge.revokeReason = undefined;
  await badge.save();
  res.send(badgeView(badge, event));
});

/** A replacement for a lost badge: the same person and staff ID, a new QR. The old QR stops working. */
router.post("/badges/:badgeId/reissue", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  badge.token = newBadgeToken();
  badge.status = "active";
  badge.revokedAt = undefined;
  badge.revokedBy = undefined;
  badge.revokeReason = undefined;
  badge.reissuedAt = new Date();
  await badge.save();
  res.send(badgeView(badge, event));
});

/** Removes a badge nobody has scanned, such as one made by mistake. A used one is revoked instead. */
router.delete("/badges/:badgeId", ...guard, async (req, res) => {
  const event: any = await loadManagedEvent(req, res, "events.manage");
  if (!event) return;
  const badge = await loadBadge(req, res, event);
  if (!badge) return;
  if (await badgeScanModel.exists({ badge: badge._id })) {
    return res.status(409).send({ errorMessage: tr("This badge has been scanned, so it is kept for the record. Revoke it instead") });
  }
  await deleteBadgePhoto(badge.photo);
  await badge.deleteOne();
  res.send({ deleted: true });
});

export default router;
