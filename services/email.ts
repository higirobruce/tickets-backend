import { emailModel, EmailStatuses } from "../models/emails";
import { userModel } from "../models/users";
import { routeFor } from "./sms/routes";
import { queueEmail, emailConfigured } from "./outbox";
import { activatedEmail, inviteEmail, newSignupEmail, passwordChangedEmail, paymentRejectedEmail, paymentReversedEmail, resetEmail, ticketsCancelledEmail, signupReceivedEmail, ticketEmail, EmailLanguage } from "./emailTemplates";
import { ticketKey } from "./ticketCodes";
import { webUrl } from "./tickets";
import { msg, requestLanguage } from "./i18n";

export { emailConfigured };

export const EMAIL_NEEDED = msg("Enter a valid email address: the tickets are sent to it");

/** An organiser can ask for one ticket's email again this many times, so a typing slip never becomes a flood. */
export const MAX_EMAIL_RESENDS = 5;

/** The address trimmed and lowercased when it can be one, otherwise null. Not a delivery check: that is the mail server's. */
export function validEmail(value: unknown): string | null {
  const email = String(value ?? "").trim().toLowerCase();
  if (!email || email.length > 254 || /\s/.test(email) || email.includes("..")) return null;
  return /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)*\.[^@\s.]{2,}$/.test(email) ? email : null;
}

/** An address with most of its name hidden, for telling a buyer where their copy went: "j••••@gmail.com". */
export function maskedEmail(email?: string | null) {
  const clean = validEmail(email);
  if (!clean) return undefined;
  const [name, domain] = clean.split("@");
  return `${name[0]}${"•".repeat(Math.min(4, Math.max(1, name.length - 1)))}@${domain}`;
}

/**
 * What the person chose on the website, when we know it. Otherwise their phone's country: Burundi (fr, rn)
 * reads French, everyone else English, and without a phone French like the SMS.
 */
export function emailLanguage(phone?: string | null, chosen?: string | null): EmailLanguage {
  if (chosen === "fr" || chosen === "en") return chosen;
  if (!phone) return "fr";
  // The country's SMS route decides when there is one; a number from a country with no route reads English.
  const lang = routeFor(phone)?.language ?? (String(phone).replace(/\D/g, "").startsWith("257") ? "fr" : "en");
  return lang === "fr" || lang === "rn" ? "fr" : "en";
}

/** Queues an email and never throws: an email problem must not fail a purchase, a reset or an activation. */
async function queue(message: Parameters<typeof queueEmail>[0]) {
  if (!emailConfigured() || !message.to) return false;
  try {
    await queueEmail(message);
    return true;
  } catch (err) {
    console.error(`Could not queue the "${message.subject}" email to ${message.to}:`, err);
    return false;
  }
}

export interface TicketEmailOptions {
  name?: string | null;
  /** The language of the buyer's phone; the email follows it unless `language` says otherwise. */
  phone?: string | null;
  /** The language the buyer chose on the website. */
  language?: string | null;
  resend?: boolean;
  by?: any;
}

/** One email for each ticket, as with the SMS, so that each can be passed on by itself. */
export async function emailTickets(to: string, tickets: any[], event: any | null, options: TicketEmailOptions = {}) {
  let queued = tickets.length > 0;
  for (const ticket of tickets) {
    const built = ticketEmail({
      ticket,
      event,
      name: options.name,
      language: emailLanguage(options.phone, options.language),
      link: `${webUrl()}/tickets/${ticketKey(ticket)}?showOnly=1`,
    });
    queued = (await queue({ kind: "tickets", to, ...built, tickets: [ticket._id], resend: options.resend, by: options.by })) && queued;
  }
  return queued;
}

export async function emailPasswordReset(to: string, link: string, phone?: string | null) {
  // Whoever asks for the reset is the one who reads it.
  return queue({ kind: "reset", to, ...resetEmail(emailLanguage(phone, requestLanguage()), link), sensitive: true });
}

export async function emailInvite(to: string, link: string, language?: string | null) {
  return queue({ kind: "invite", to, ...inviteEmail(emailLanguage(undefined, language), link), sensitive: true });
}

/** Tells the person an administrator gave them a new password, in their language: the one they last used, else by their phone. */
export async function emailPasswordChanged(to: string, phone?: string | null, language?: string | null) {
  return queue({ kind: "password-changed", to, ...passwordChangedEmail(emailLanguage(phone, language), `${webUrl()}/admin`) });
}

export async function emailAccountActive(to: string, link: string, phone?: string | null, language?: string | null) {
  return queue({ kind: "activated", to, ...activatedEmail(emailLanguage(phone, language), link) });
}

export async function emailSignupReceived(to: string, organisation: string, phone?: string | null, language?: string | null) {
  return queue({ kind: "signup", to, ...signupReceivedEmail(emailLanguage(phone, language), organisation) });
}

/** Tells every active admin with an email address that an organiser is waiting to be activated. */
export async function emailAdminsNewSignup(account: { organisation?: string; firstName?: string; lastName?: string; email: string; phone?: string }) {
  if (!emailConfigured()) return 0;
  const admins = await userModel.find({ $or: [{ role: "admin" }, { role: "platform", rights: "organisers.manage" }], email: { $exists: true, $ne: "" }, status: { $nin: ["pending", "deactivated"] } }).select("email language");
  const name = [account.firstName, account.lastName].filter(Boolean).join(" ") || account.email;
  const about = { organisation: account.organisation, name, email: account.email, phone: account.phone };
  let queued = 0;
  // Each admin in their own language, whatever the person signing up chose.
  for (const admin of admins) {
    const built = newSignupEmail(about, `${webUrl()}/admin/platform`, admin.language === "fr" ? "fr" : "en");
    if (await queue({ kind: "signup-admin", to: admin.email, ...built })) queued++;
  }
  return queued;
}

export async function emailPaymentReversed(to: string, about: { eventTitle?: string; refs: string[]; transactionId: string }, phone?: string | null, language?: string | null) {
  return queue({ kind: "payment-reversed", to, ...paymentReversedEmail(emailLanguage(phone, language), about) });
}

export async function emailTicketsCancelled(to: string, about: { eventTitle?: string; refs: string[] }, phone?: string | null) {
  return queue({ kind: "tickets-cancelled", to, ...ticketsCancelledEmail(emailLanguage(phone, null), about) });
}

export async function emailPaymentRejected(to: string, transactionId: string, phone?: string | null, language?: string | null) {
  return queue({ kind: "payment-rejected", to, ...paymentRejectedEmail(emailLanguage(phone, language), transactionId) });
}

export interface TicketEmailInfo {
  /** Is email set up on this server at all? */
  configured: boolean;
  to?: string;
  /** "off" (not set up), "none" (an address but nothing sent), "queued", "sent" or "failed". */
  status: "off" | "none" | "queued" | "sent" | "failed";
  sentAt?: Date;
  attempts?: number;
  /** Why it failed, in the mail server's words. */
  error?: string;
  /** The mail server said this address cannot receive mail. */
  permanent?: boolean;
  resends: number;
  maxResends: number;
}

/** Did this ticket's email go out? For the organiser's ticket dialog. */
export async function ticketEmailInfo(ticket: any): Promise<TicketEmailInfo> {
  const configured = emailConfigured();
  const to = validEmail(ticket.buyer?.email) ?? undefined;
  const last: any = await emailModel.findOne({ kind: "tickets", tickets: ticket._id }).sort({ createdAt: -1 });
  const resends = await emailModel.countDocuments({ kind: "tickets", tickets: ticket._id, resend: true });
  const base = { configured, resends, maxResends: MAX_EMAIL_RESENDS };
  if (!last) return { ...base, to, status: !configured ? "off" : "none" };
  const status = last.status === EmailStatuses.sent ? "sent" : last.status === EmailStatuses.failed ? "failed" : "queued";
  return {
    ...base,
    to: last.to,
    status,
    sentAt: last.sentAt,
    attempts: last.attempts,
    error: status === "failed" || (status === "queued" && last.attempts > 0) ? last.lastError || undefined : undefined,
    permanent: last.permanent || undefined,
  };
}
