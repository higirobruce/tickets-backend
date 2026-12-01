import type { Model } from "mongoose";

/** Words the API already uses where a slug would go: GET /events/mine and /events/assigned. */
const RESERVED = new Set(["mine", "assigned"]);

export const isObjectId = (value: string) => /^[0-9a-f]{24}$/i.test(value);

/** "Buja Fest 2025" becomes "buja-fest-2025". Accents are dropped; anything else becomes a hyphen. */
export function slugify(title: unknown) {
  const slug = String(title ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 80)
    .replace(/-+$/, "");
  return slug || "event";
}

/** The title's slug, or the first of "-2", "-3"... that no event has yet. */
export async function freeSlug(model: Model<any>, title: unknown) {
  const base = slugify(title);
  const same = await model.find({ slug: new RegExp(`^${base}(-\\d+)?$`) }).select("slug").lean();
  const taken = new Set(same.map((e: any) => e.slug));
  const unusable = (slug: string) => taken.has(slug) || RESERVED.has(slug) || isObjectId(slug);
  if (!unusable(base)) return base;
  let n = 2;
  while (unusable(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

/** Gives a slug to events saved before there were slugs, oldest first. Safe to run at every start. */
export async function fillMissingSlugs(model: Model<any>) {
  await model.init(); // the unique index comes first
  const missing = await model.find({ slug: { $exists: false } }).sort({ createdAt: 1, _id: 1 }).select("title").lean();
  for (const event of missing as any[]) {
    await model.updateOne(
      { _id: event._id, slug: { $exists: false } },
      { $set: { slug: await freeSlug(model, event.title) } },
      { timestamps: false }
    );
  }
  return missing.length;
}
