import rateLimit from "express-rate-limit";
import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { emailModel, EmailStatuses } from "../models/emails";
import { tr } from "./i18n";

/** Defences for the one door where a stranger can create an account: organiser sign-up. */

/** Temporary mailbox services seen signing up, plus the best known ones. BLOCKED_EMAIL_DOMAINS adds more. */
const THROWAWAY = [
  "petchi.uk",
  "bwmyga.com",
  "gmeenramy.com",
  "mailinator.com",
  "guerrillamail.com",
  "sharklasers.com",
  "10minutemail.com",
  "temp-mail.org",
  "tempmail.com",
  "yopmail.com",
  "trashmail.com",
  "getnada.com",
  "dispostable.com",
  "maildrop.cc",
  "throwawaymail.com",
];

/** `email` must already be trimmed and lowercased. */
export function isThrowaway(email: string) {
  const domain = email.split("@")[1] || "";
  const extra = (process.env.BLOCKED_EMAIL_DOMAINS || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  return [...THROWAWAY, ...extra].some((d) => domain === d || domain.endsWith(`.${d}`));
}

/**
 * Whether an account already uses this Gmail inbox under another spelling. Gmail ignores dots and anything
 * after a "+", so one person can otherwise sign up any number of times.
 */
export async function inboxTaken(email: string) {
  const [name, domain] = email.split("@");
  if (domain !== "gmail.com" && domain !== "googlemail.com") return false;
  const letters = name.split("+")[0].replace(/\./g, "");
  if (!letters) return false;
  const spelled = [...letters].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\.*");
  const same = new RegExp(`^\\.*${spelled}\\.*(\\+[^@]*)?@(gmail|googlemail)\\.com$`);
  return Boolean(await userModel.exists({ email: same }));
}

const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

/** Counts accounts actually asked for: a form sent back with a mistake does not use up the allowance. */
const signupLimit = (max: number, everyone = false) =>
  rateLimit({
    windowMs: 60 * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skipFailedRequests: true,
    ...(everyone && { keyGenerator: () => "everyone" }),
    skip: (req) => isTest || req.method !== "POST",
    message: () => ({ errorMessage: tr("Too many sign-ups right now. Please try again in an hour.") }),
  });

/**
 * A few accounts an hour from one address, and a ceiling for all addresses together, so that someone who
 * changes address cannot fill the approval list or use up the mailbox's daily sending.
 */
export const signupLimits = () => [
  signupLimit(Number(process.env.SIGNUPS_PER_ADDRESS_HOURLY) || 3),
  signupLimit(Number(process.env.SIGNUPS_HOURLY) || 15, true),
];

/**
 * Sign-ups since a date that nobody has acted on: organisers still waiting for approval, with no events.
 * Accounts that were approved, deactivated or are older are never among them. `keep` spares addresses by name.
 */
export async function waitingSignups(since: Date, keep: string[] = []) {
  const spared = new Set(keep.map((email) => email.trim().toLowerCase()));
  const waiting = await userModel
    .find({ role: "organiser", status: "pending", createdAt: { $gte: since } })
    .select("organisation firstName lastName email phoneNumber language createdAt")
    .sort({ createdAt: 1 })
    .lean();
  const owners = new Set((await eventModel.find({ owner: { $in: waiting.map((a) => a._id) } }).distinct("owner")).map(String));
  return waiting.filter((a) => !spared.has(a.email) && !owners.has(String(a._id)));
}

/** Removes them, and any email to them not yet sent. Anyone approved since they were listed stays. */
export async function removeSignups(accounts: { _id: unknown; email: string }[]) {
  const filter = { _id: { $in: accounts.map((a) => a._id) }, role: "organiser" as const, status: "pending" };
  const emails = await userModel.find(filter).distinct("email");
  const removed = (await userModel.deleteMany(filter)).deletedCount;
  const unsent = (await emailModel.deleteMany({ to: { $in: emails }, status: EmailStatuses.queued })).deletedCount;
  return { removed, unsent };
}
