import crypto from "crypto";
import mongoose from "mongoose";
import { badgeModel } from "../models/badges";
import { eventModel } from "../models/events";
import { ALPHABET } from "./ticketCodes";
import { webUrl } from "./tickets";
import { msg } from "./i18n";

export interface BadgeRole {
  key: string;
  label: string;
  /** Three letters in the staff ID. */
  code: string;
  /** The band at the foot of the badge, and its text. */
  color: string;
  ink: string;
  /** What the role may reach, until the organiser changes it. */
  zones: string[];
}

export const BADGE_ROLES: BadgeRole[] = [
  { key: "security", label: msg("Security"), code: "SEC", color: "#C62828", ink: "#FFFFFF", zones: [msg("All areas")] },
  { key: "media", label: msg("Media"), code: "MED", color: "#1565C0", ink: "#FFFFFF", zones: [msg("Stage front"), msg("Press area")] },
  { key: "protocol", label: msg("Protocol"), code: "PRO", color: "#AD1457", ink: "#FFFFFF", zones: [msg("VIP"), msg("Backstage")] },
  { key: "promoters", label: msg("Promoters"), code: "PRM", color: "#F5A623", ink: "#2D0A3F", zones: [msg("Public areas")] },
  { key: "agents", label: msg("Agents"), code: "AGT", color: "#2E7D32", ink: "#FFFFFF", zones: [msg("Ticket desks"), msg("Public areas")] },
  { key: "gate", label: msg("Gate scanners"), code: "GSC", color: "#2D0A3F", ink: "#F5A623", zones: [msg("Entry gates")] },
];

export const IN_HOUSE = msg("In-house");
export const MAX_ZONES = 8;
export const MAX_ZONE_LENGTH = 40;
export const TOKEN_LENGTH = 12;
const TOKEN = new RegExp(`^[${ALPHABET}]{${TOKEN_LENGTH}}$`);

/** The zones the server sets up by itself: only these are translated; what an organiser typed stays as typed. */
export const DEFAULT_ZONES = new Set(BADGE_ROLES.flatMap((r) => r.zones));

/** The text colour that reads on a band of this colour. */
export function inkFor(color: string) {
  const known = BADGE_ROLES.find((r) => r.color.toLowerCase() === color.toLowerCase());
  if (known) return known.ink;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.55 ? "#2D0A3F" : "#FFFFFF";
}

type WithRoles = { badgeZones?: any; badgeRoles?: any } | null | undefined;

/**
 * The roles of an event. The organiser's own list when they have made one; otherwise the default roles
 * with the zones they chose in place of the defaults.
 */
export function rolesOf(event: WithRoles): BadgeRole[] {
  const own = event?.badgeRoles;
  if (Array.isArray(own) && own.length) {
    return own.map((r: any) => ({ key: r.key, label: r.label, code: r.code, color: r.color, ink: r.ink || inkFor(r.color), zones: Array.isArray(r.zones) ? r.zones : [] }));
  }
  const custom = event?.badgeZones || {};
  return BADGE_ROLES.map((role) => ({ ...role, zones: Array.isArray(custom[role.key]) ? custom[role.key] : role.zones }));
}

/** The role with this key in this event, or undefined. */
export const roleOf = (event: WithRoles, key: unknown) => (typeof key === "string" ? rolesOf(event).find((r) => r.key === key) : undefined);

/** The zones one badge opens: its own if set, else its role's for the event. */
export function zonesOf(badge: { role: string; zones?: string[] | null }, event: WithRoles) {
  if (badge.zones?.length) return badge.zones;
  return rolesOf(event).find((r) => r.key === badge.role)?.zones || [];
}

/** Tidies a list of zones typed by a person: trimmed, no blanks or repeats, a few and short. Null when it is not a list. */
export function cleanZones(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const zones: string[] = [];
  for (const raw of value) {
    const zone = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_ZONE_LENGTH);
    if (zone && !zones.some((z) => z.toLowerCase() === zone.toLowerCase())) zones.push(zone);
  }
  return zones.slice(0, MAX_ZONES);
}

/** A new random code for a badge: 60 bits, so no one can guess another person's. */
export function newBadgeToken() {
  let token = "";
  for (let i = 0; i < TOKEN_LENGTH; i++) token += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return token;
}

/** The code in what was scanned or typed: a bare code, or the link in the QR. Null when it is neither. */
export function tokenFrom(text: string): string | null {
  const typed = String(text).trim().toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const link = String(text).match(/\/b\/([0-9A-Za-z]{12})(?:[/?#]|$)/);
  const candidate = link ? link[1].toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1") : typed;
  return TOKEN.test(candidate) ? candidate : null;
}

/** What the QR on a badge holds: a link to the public check, with the badge's own code. */
export const badgeLink = (token: string) => `${webUrl()}/b/${token}`;

const STAFF_ID = /^[A-Z0-9]{2,8}-[A-Z]{3}-\d{4,}$/;
/** A staff ID as typed, or null: "bf25 sec 0042" reads as BF25-SEC-0042. */
export function staffIdFrom(text: string): string | null {
  const t = String(text).trim().toUpperCase().replace(/\s+/g, "-");
  return STAFF_ID.test(t) ? t : null;
}

/** The start of an event's staff IDs: the initials of its name and the year ("Buja Fest 2025" gives BF25). */
export function prefixFor(event: { title?: string; date?: any }) {
  const title = String(event.title || "");
  const initials = title
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^A-Za-z]+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((w) => w[0].toUpperCase())
    .join("") || "EV";
  const year = title.match(/\b(20\d{2})\b/)?.[1] ?? String(new Date(event.date || Date.now()).getUTCFullYear());
  return `${initials}${year.slice(-2)}`;
}

/** The next staff ID for a role: the event's prefix, the role's code, and a number that only goes up. */
export async function nextStaffId(event: any, role: BadgeRole) {
  const prefix = event.badgePrefix || prefixFor(event);
  if (!event.badgePrefix) {
    await eventModel.updateOne({ _id: event._id, badgePrefix: { $exists: false } }, { $set: { badgePrefix: prefix } });
  }
  const updated: any = await eventModel.findOneAndUpdate({ _id: event._id }, { $inc: { [`badgeCounters.${role.code}`]: 1 } }, { returnDocument: "after" });
  const number = updated?.badgeCounters?.[role.code] ?? 1;
  return `${updated?.badgePrefix || prefix}-${role.code}-${String(number).padStart(4, "0")}`;
}

export interface NewBadge {
  fullName: string;
  role: string;
  organisation?: string;
  zones?: string[] | null;
}

const NAME_MAX = 80;
const ORG_MAX = 60;
export const cleanName = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
export const cleanOrganisation = (value: unknown) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim().slice(0, ORG_MAX);
  return !text || /^(-|in[\s-]?house|interne|maison)$/i.test(text) ? IN_HOUSE : text;
};

/** Makes the badge: a staff ID in its role's numbering and a fresh code. */
export async function createBadge(event: any, input: NewBadge, by?: string) {
  const role = roleOf(event, input.role)!;
  const staffId = await nextStaffId(event, role);
  return badgeModel.create({
    event: event._id,
    staffId,
    token: newBadgeToken(),
    fullName: cleanName(input.fullName),
    role: role.key,
    organisation: cleanOrganisation(input.organisation),
    zones: input.zones?.length ? input.zones : undefined,
    createdBy: by ? new mongoose.Types.ObjectId(by) : undefined,
  });
}

/** A badge as the organiser sees it. The code stays on the server except in the QR and the check link. */
export function badgeView(badge: any, event: any, extra: Record<string, unknown> = {}) {
  const role = rolesOf(event).find((r) => r.key === badge.role);
  return {
    _id: badge._id,
    staffId: badge.staffId,
    fullName: badge.fullName,
    role: badge.role,
    roleLabel: role?.label || badge.role,
    color: role?.color,
    ink: role?.ink,
    organisation: badge.organisation,
    zones: zonesOf(badge, event),
    ownZones: Boolean(badge.zones?.length),
    hasPhoto: Boolean(badge.photo),
    status: badge.status,
    revokedAt: badge.revokedAt,
    revokeReason: badge.revokeReason,
    reissuedAt: badge.reissuedAt,
    createdAt: badge.createdAt,
    ...extra,
  };
}
