import { endOf } from "./eventTiming";
import { tr } from "./i18n";
import { MAX_ADMITS } from "./entry";

/** Shapes an event for public responses: its end time, `remaining` per package and a derived `soldOut`. */
export function publicEvent(doc: any) {
  const event = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
  if (event.date) event.endDate = endOf(event);
  // Staff badge settings are the organiser's business.
  delete event.badgePrefix;
  delete event.badgeZones;
  delete event.badgeRoles;
  delete event.badgeCounters;
  event.packages = (event.packages || []).map((pkg: any) => {
    const remaining = typeof pkg.capacity === "number" ? Math.max(0, pkg.capacity - (pkg.sold || 0)) : null;
    return { ...pkg, remaining, soldOut: Boolean(pkg.soldOut) || remaining === 0 };
  });
  return event;
}

/**
 * How many people a package admits, as it should be stored. One person is the same as saying nothing. A
 * package sent without the setting at all keeps what it had, so an older page that does not know about it
 * cannot wipe it by saving; clearing it is sending null.
 */
function admitsFrom(pkg: any, current?: any) {
  if (!("admits" in pkg)) return current?.admits;
  return pkg.admits === "" || pkg.admits === null || pkg.admits === 1 ? undefined : pkg.admits;
}

const wrongAdmits = (packages: any[]) => {
  const wrong = packages.find((p) => p.admits !== undefined && !(Number.isInteger(p.admits) && p.admits >= 2 && p.admits <= MAX_ADMITS));
  return wrong ? tr("\"{title}\" can admit from 1 to {max} people per ticket", { title: wrong.title, max: MAX_ADMITS }) : null;
};

/** The packages of a new event, with how many people each admits cleaned up; or why they cannot be used. */
export function newPackages(incoming: unknown): { packages?: any[]; error?: string } {
  if (!Array.isArray(incoming)) return { packages: incoming as any };
  const packages = incoming.map((pkg: any) => ({ ...pkg, admits: admitsFrom(pkg) }));
  const error = wrongAdmits(packages);
  return error ? { error } : { packages };
}

/**
 * Merges an incoming package list into the stored one so `sold` survives edits.
 * Returns an error message when a capacity would drop below what is already sold.
 */
export function mergePackages(existing: any[], incoming: any[]): { packages?: any[]; error?: string } {
  const byId = new Map(existing.map((p: any) => [String(p._id), p]));
  const packages = incoming.map((pkg: any) => {
    const current = pkg._id ? byId.get(String(pkg._id)) : undefined;
    const sold = current?.sold || 0;
    const capacity = pkg.capacity === "" || pkg.capacity === null ? undefined : pkg.capacity;
    return { ...pkg, capacity, admits: admitsFrom(pkg, current), sold };
  });
  const wrong = wrongAdmits(packages);
  if (wrong) return { error: wrong };
  const bad = packages.find((p) => typeof p.capacity === "number" && p.capacity < p.sold);
  if (bad) return { error: tr("\"{title}\" already has {sold} tickets sold; capacity cannot be below that", { title: bad.title, sold: bad.sold }) };
  return { packages };
}
