import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { backendUrl } from "./tickets";
import { msg } from "./i18n";

export const MAX_POSTER_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 50_000_000;
const MAX_WIDTH = 1600;
const MAX_HEIGHT = 2000;
const ACCEPTED = ["jpeg", "png", "webp"];

/**
 * Where uploads are kept. The default is beside the backend's folder, not inside it: a deploy
 * replaces that folder, and posters have to outlive it.
 */
export function uploadsDir() {
  return path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), "..", "uploads"));
}

/** A problem with the file itself, worded for the person who chose it. */
export class PosterError extends Error {}

const WRONG_TYPE = msg("Use a JPG, PNG or WebP picture");

/**
 * Checks that the bytes really are a picture, then stores an upright, reasonably sized JPEG of it
 * with no hidden data (cameras record the place a photo was taken). Returns its public address.
 */
export async function savePoster(input: Buffer): Promise<string> {
  // Phone photos often carry harmless warnings, so only real errors refuse a file.
  const image = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" });
  // Reading the header does not decode the picture, so the size can be refused with a clear reason.
  const info = await sharp(input, { limitInputPixels: false }).metadata().catch(() => null);
  if (!info || !ACCEPTED.includes(info.format || "")) throw new PosterError(WRONG_TYPE);
  if ((info.width || 0) * (info.height || 0) > MAX_PIXELS) {
    throw new PosterError(msg("That picture has too many pixels. Use one under 50 megapixels"));
  }

  const jpeg = await image
    .rotate() // as the camera held it; the orientation tag is not kept
    .resize(MAX_WIDTH, MAX_HEIGHT, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer()
    .catch(() => {
      throw new PosterError(msg("That picture is damaged and cannot be read"));
    });

  const dir = path.join(uploadsDir(), "posters");
  const name = `${crypto.randomUUID()}.jpg`;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, name), jpeg);
  return `${backendUrl()}/uploads/posters/${name}`;
}
