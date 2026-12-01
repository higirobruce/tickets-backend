import crypto from "crypto";
import { NextFunction, Request, Response } from "express";
import { jwtSecret } from "../middleware/auth";

/**
 * Database ids never leave the server. Everything sent out carries a stand-in: the id encrypted into
 * 22 characters. The same id always gives the same stand-in, so clients can compare them and send them
 * back, and requests are translated to database ids before any route sees them.
 */

const TOKEN = /^[A-Za-z0-9_-]{22}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const CHECK = Buffer.alloc(4); // decrypting anything we did not make almost never ends in these

const key = () => crypto.createHash("sha256").update(`public-id:${jwtSecret()}`).digest();

function cipher(direction: "encrypt" | "decrypt", block: Buffer) {
  const c = direction === "encrypt" ? crypto.createCipheriv("aes-256-ecb", key(), null) : crypto.createDecipheriv("aes-256-ecb", key(), null);
  c.setAutoPadding(false); // exactly one block: a 12-byte id and the check bytes
  return Buffer.concat([c.update(block), c.final()]);
}

export function publicId(id: unknown): string {
  const hex = String(id);
  if (!OBJECT_ID.test(hex)) return hex;
  return cipher("encrypt", Buffer.concat([Buffer.from(hex, "hex"), CHECK])).toString("base64url");
}

/** The database id behind a stand-in, or null when the text is not one. */
export function databaseId(token: unknown): string | null {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  const block = cipher("decrypt", Buffer.from(token, "base64url"));
  return block.subarray(12).equals(CHECK) ? block.subarray(0, 12).toString("hex") : null;
}

/** For `app.set("json replacer")`: every database id in a response goes out as its stand-in. */
export function hideIds(this: any, field: string, value: unknown) {
  const original = this[field];
  return original?._bsontype === "ObjectId" ? publicId(original) : value;
}

function translate(value: any, depth = 0): any {
  if (typeof value === "string") return databaseId(value) ?? value;
  if (depth > 8 || value === null || typeof value !== "object") return value;
  for (const field of Object.keys(value)) value[field] = translate(value[field], depth + 1);
  return value;
}

/** Turns stand-ins in the address and the body back into database ids. */
export function acceptPublicIds(req: Request, _res: Response, next: NextFunction) {
  req.url = req.url.replace(/([/=])([A-Za-z0-9_-]{22})(?=$|[/?&.])/g, (whole, lead, token) => {
    const id = databaseId(token);
    return id ? lead + id : whole;
  });
  if (req.body) translate(req.body);
  next();
}
