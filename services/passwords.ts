import mongoose from "mongoose";
import { generateSalt, hashPassword, readablePassword } from "./users";
import { msg } from "./i18n";

export const PASSWORD_MIN = 6;
export const PASSWORD_MAX = 128;

const TOO_SHORT = msg("Password must be at least 6 characters");
const TOO_LONG = msg("Password can be up to 128 characters");
const NONE_GIVEN = msg("Type a password, or ask for one to be made");

/**
 * The password an admin chose, or one made for them when they asked for that. A typed password follows the
 * same rule as every other password here. Typed wins when both are sent.
 */
export function readNewPassword(body: any): { password: string; made: boolean } | { error: string } {
  const typed = body?.password;
  if (typed === undefined || typed === null || typed === "") {
    return body?.generate === true ? { password: readablePassword(), made: true } : { error: NONE_GIVEN };
  }
  if (typeof typed !== "string" || typed.length < PASSWORD_MIN) return { error: TOO_SHORT };
  if (typed.length > PASSWORD_MAX) return { error: TOO_LONG };
  return { password: typed, made: false };
}

/**
 * Gives an account a password somebody else chose. Any reset link or invitation waiting is spent, and what
 * was given and by whom is kept; `passwordSet` also ends the logins made before it.
 */
export async function setPasswordFor(account: any, by: string, password: string) {
  const salt = generateSalt();
  account.salt = salt;
  account.password = hashPassword(password, salt);
  account.reset = undefined;
  account.invitePending = undefined;
  account.passwordSet = { by: new mongoose.Types.ObjectId(by), at: new Date() };
  await account.save();
}
