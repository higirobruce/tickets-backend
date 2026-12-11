import crypto from "crypto";
import { badgeModel } from "../models/badges";
import { BadgeRole, cleanZones, inkFor, rolesOf } from "./badges";
import { tr } from "./i18n";

export const MAX_ROLES = 20;
export const MAX_ROLE_LABEL = 30;

/** Colours offered for a role's band, which the badge prints in. Any six-digit colour is accepted. */
export const ROLE_COLORS = ["#C62828", "#E65100", "#F5A623", "#2E7D32", "#00838F", "#1565C0", "#4527A0", "#AD1457", "#6D4C41", "#455A64", "#2D0A3F", "#212121"];

const fold = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const cleanLabel = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_ROLE_LABEL);
const newKey = () => `r${crypto.randomBytes(4).toString("hex")}`;
const letters = (value: unknown) => String(value ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z]/g, "");

/** A code for a role named `label` that none of `taken` has: three of its letters in order, the first ones that are free. */
function codeFor(label: string, taken: Set<string>) {
  const l = (letters(label) + "XXX").slice(0, 30);
  for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) for (let k = j + 1; k < l.length; k++) {
    const code = l[i] + l[j] + l[k];
    if (!taken.has(code)) return code;
  }
  for (const a of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") if (!taken.has(a + b + c)) return a + b + c;
  return "XXX";
}

type Saved = { roles: BadgeRole[] } | { error: string };

/**
 * The roles an organiser sent as an event's whole list. A role with a `key` is one the event already has: it
 * keeps its key, and its code once badges carry it. A role without one is new. A role with badges cannot be left out.
 */
export async function planRoles(event: any, input: unknown): Promise<Saved> {
  if (!Array.isArray(input) || !input.length) return { error: tr("Send the list of roles") };
  if (input.length > MAX_ROLES) return { error: tr("An event can have up to {max} roles", { max: MAX_ROLES }) };
  const current = rolesOf(event);
  const used = new Set<string>((await badgeModel.distinct("role", { event: event._id })).map(String));

  const roles: BadgeRole[] = [];
  const keys = new Set<string>();
  const codes = new Set<string>();
  const labels = new Set<string>();
  for (const item of input as any[]) {
    if (!item || typeof item !== "object") return { error: tr("Send the list of roles") };
    const before = item.key === undefined || item.key === null ? undefined : current.find((r) => r.key === item.key);
    if (item.key !== undefined && item.key !== null && !before) return { error: tr("Choose a role from the list") };
    if (before && keys.has(before.key)) return { error: tr("The same role is listed twice") };

    const label = item.label === undefined && before ? before.label : cleanLabel(item.label);
    if (!label) return { error: tr("Give every role a name") };
    if (labels.has(fold(label))) return { error: tr("Two roles are called \"{name}\"", { name: label }) };

    const color = item.color === undefined ? before?.color ?? ROLE_COLORS[roles.length % ROLE_COLORS.length] : String(item.color).toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(color)) return { error: tr("Choose a colour for each role") };

    const zones = item.zones === undefined ? before?.zones ?? [] : cleanZones(item.zones);
    if (!zones) return { error: tr("Zones must be a list") };

    let code: string;
    if (before && used.has(before.key)) code = before.code; // printed on badges already
    else if (item.code !== undefined && item.code !== null && String(item.code).trim() !== "") {
      code = letters(item.code);
      if (code.length !== 3) return { error: tr("A role's code is three letters") };
    } else code = before?.code ?? "";
    if (code && codes.has(code)) return { error: tr("The code {code} is used by two roles", { code }) };
    if (!code) code = codeFor(label, codes);

    const key = before?.key ?? newKey();
    keys.add(key);
    codes.add(code);
    labels.add(fold(label));
    roles.push({ key, label, code, color, ink: inkFor(color), zones });
  }
  for (const role of current) {
    if (!keys.has(role.key) && used.has(role.key)) return { error: tr("\"{name}\" has badges, so it cannot be removed", { name: tr(role.label) }) };
  }
  return { roles };
}

/** Saves the list as the event's own. */
export async function saveRoles(event: any, roles: BadgeRole[]) {
  event.badgeRoles = roles;
  event.markModified("badgeRoles");
  await event.save();
}

/**
 * The roles of `from` brought into `event`: a role with the same name takes its colour and zones, one the event
 * lacks is added, and nothing is taken away. Codes already in use stay as they are.
 */
export function mergeRoles(event: any, from: any): Saved {
  const have = rolesOf(event);
  const source = rolesOf(from);
  const sameName = (a: BadgeRole, b: BadgeRole) => fold(a.label) === fold(b.label);
  const merged = have.map((role) => {
    const match = source.find((s) => sameName(s, role));
    return match ? { ...role, color: match.color, ink: match.ink, zones: [...match.zones] } : role;
  });
  const taken = new Set(merged.map((r) => r.code));
  for (const role of source) {
    if (have.some((h) => sameName(h, role))) continue;
    const code = taken.has(role.code) ? codeFor(role.label, taken) : role.code;
    taken.add(code);
    merged.push({ ...role, key: newKey(), code, zones: [...role.zones] });
  }
  if (merged.length > MAX_ROLES) return { error: tr("An event can have up to {max} roles", { max: MAX_ROLES }) };
  return { roles: merged };
}
