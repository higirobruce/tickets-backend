import { endOf } from "./eventTiming";
import { tr } from "./i18n";

/** Shapes an event for public responses: its end time, `remaining` per package and a derived `soldOut`. */
export function publicEvent(doc: any) {
  const event = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
  if (event.date) event.endDate = endOf(event);
  // Staff badge settings are the organiser's business.
  delete event.badgePrefix;
  delete event.badgeZones;
  delete event.badgeCounters;
  event.packages = (event.packages || []).map((pkg: any) => {
    const remaining = typeof pkg.capacity === "number" ? Math.max(0, pkg.capacity - (pkg.sold || 0)) : null;
    return { ...pkg, remaining, soldOut: Boolean(pkg.soldOut) || remaining === 0 };
  });
  return event;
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
    return { ...pkg, capacity, sold };
  });
  const bad = packages.find((p) => typeof p.capacity === "number" && p.capacity < p.sold);
  if (bad) return { error: tr("\"{title}\" already has {sold} tickets sold; capacity cannot be below that", { title: bad.title, sold: bad.sold }) };
  return { packages };
}
