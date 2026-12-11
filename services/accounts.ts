import { userModel } from "../models/users";
import sendMessage from "./sms";
// Routing helpers come from ./sms/routes, not the index, because tests mock the index with only a default export.
import { languageFor } from "./sms/routes";
import { accountActiveText } from "./sms/templates";
import { emailAccountActive } from "./email";
import { toInternational, webUrl } from "./tickets";
import { msg } from "./i18n";

/**
 * An account is "pending" from sign-up until an admin activates it, then "active" or "deactivated".
 * Accounts made before activation existed count as active.
 */
export type AccountStatus = "pending" | "active" | "deactivated";

export const statusOf = (account: { status?: string | null }): AccountStatus =>
  account.status === "pending" || account.status === "deactivated" ? account.status : "active";

/** Why an account may not be used: its own status, or for gate staff and members their organiser's. */
export type Blocked = "pending" | "deactivated" | "organiser";

export const BLOCKED_MESSAGES: Record<Blocked, string> = {
  pending: msg("Your account is awaiting approval. You can log in once it is activated."),
  deactivated: msg("Your account has been deactivated. Contact TikEventz to have it activated again."),
  organiser: msg("The organiser you work for is not active. Contact them or TikEventz."),
};

export async function blockedReason(account: { status?: string | null; role?: string | null; organiser?: unknown }): Promise<Blocked | null> {
  const own = statusOf(account);
  if (own !== "active") return own;
  if (account.role === "member" && !account.organiser) return "organiser"; // a member with no organiser works for nobody
  if ((account.role === "staff" || account.role === "member" || account.role === "agent") && account.organiser) {
    const organiser = await userModel.findById(account.organiser).select("status");
    if (!organiser || statusOf(organiser) !== "active") return "organiser";
  }
  return null;
}

/**
 * Ids, as text, of the organisers whose events are off sale and off the public site. Events made by the
 * platform's own people are the platform's, and stay when their account is deactivated.
 */
export async function inactiveOwners() {
  const ids = await userModel.find({ role: "organiser", status: { $in: ["pending", "deactivated"] } }).distinct("_id");
  return new Set(ids.map(String));
}

/** Events from before accounts had owners stay public. */
export async function ownerIsActive(owner: unknown) {
  if (!owner) return true;
  const account = await userModel.findById(owner).select("role status");
  return !account || account.role !== "organiser" || statusOf(account) === "active";
}

export function accountPhone(account: any) {
  const p = account?.phoneNumber;
  return p?.phone ? toInternational(`${p.countryCode || "257"}${p.phone}`) : undefined;
}

/**
 * Tells someone they can now log in, by whatever delivery this server has set up, in the language they last
 * used on the website. Never fails the activation.
 */
export function notifyActivated(account: any) {
  const link = `${webUrl()}/admin`;
  const phone = accountPhone(account);
  if (phone) sendMessage(phone, accountActiveText(account.language || languageFor(phone), link), "TIKEVENTZ");
  void emailAccountActive(account.email, link, phone, account.language);
}

/** A name as typed: trimmed, or null when it is not text or too long to be a name. */
export const textOf = (value: unknown) => (typeof value === "string" && value.trim().length <= 100 ? value.trim() : null);
