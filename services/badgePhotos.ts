import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { badgeModel } from "../models/badges";
import { eventModel } from "../models/events";
import { endOf } from "./eventTiming";
import { PosterError, uploadsDir } from "./uploads";
import { msg } from "./i18n";

export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 50_000_000;
const SIZE = 500;
const ACCEPTED = ["jpeg", "png", "webp"];
const NAME = /^[0-9a-f-]{36}\.jpg$/;

/**
 * Where staff photos are kept: a folder the web server never serves, beside the uploads folder so a
 * deploy leaves it alone. Photos leave it only through the logged-in routes and the badge PDF.
 */
export function privateDir() {
  return path.resolve(process.env.PRIVATE_DIR || path.join(path.dirname(uploadsDir()), "private"));
}

const folder = () => path.join(privateDir(), "badge-photos");

/**
 * Checks the bytes really are a picture, then stores a square head-and-shoulders JPEG of it: upright, with
 * no hidden data such as where it was taken, cropped toward the part with the most detail (the face).
 * Returns the file's name.
 */
export async function saveBadgePhoto(input: Buffer): Promise<string> {
  const info = await sharp(input, { limitInputPixels: false }).metadata().catch(() => null);
  if (!info || !ACCEPTED.includes(info.format || "")) throw new PosterError(msg("Use a JPG, PNG or WebP picture"));
  if ((info.width || 0) * (info.height || 0) > MAX_PIXELS) throw new PosterError(msg("That picture has too many pixels. Use one under 50 megapixels"));
  const jpeg = await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" })
    .rotate()
    .resize(SIZE, SIZE, { fit: "cover", position: sharp.strategy.attention })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer()
    .catch(() => {
      throw new PosterError(msg("That picture is damaged and cannot be read"));
    });
  const name = `${crypto.randomUUID()}.jpg`;
  await fs.mkdir(folder(), { recursive: true });
  await fs.writeFile(path.join(folder(), name), jpeg);
  return name;
}

/** A stored photo's bytes, or null when there is none (or the name is not one we made). */
export async function readBadgePhoto(name?: string | null): Promise<Buffer | null> {
  if (!name || !NAME.test(name)) return null;
  return fs.readFile(path.join(folder(), name)).catch(() => null);
}

export async function deleteBadgePhoto(name?: string | null) {
  if (name && NAME.test(name)) await fs.rm(path.join(folder(), name), { force: true });
}

/** How long photos are kept after their event ended. */
export const photoDays = () => Math.max(1, Number(process.env.BADGE_PHOTO_DAYS) || 30);

/** Deletes the photos of events that ended more than `days` ago. The badges stay, without a picture. */
export async function purgeOldBadgePhotos(days = photoDays(), now = new Date()) {
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const events = (await eventModel.find({ date: { $lt: cutoff } }).select("date endDate")).filter((e: any) => endOf(e) < cutoff);
  if (!events.length) return 0;
  const badges = await badgeModel.find({ event: { $in: events.map((e) => e._id) }, photo: { $exists: true, $ne: null } }).select("photo");
  for (const badge of badges) await deleteBadgePhoto(badge.photo);
  await badgeModel.updateMany({ _id: { $in: badges.map((b) => b._id) } }, { $unset: { photo: "" } });
  return badges.length;
}
