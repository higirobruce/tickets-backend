import crypto from "crypto";
import QRCode from "qrcode";
import { eventModel } from "../models/events";
import createTicket from "../controllers/controllerTickets";
import sendMessage from "../services/sms";
// Routing helpers come from ./sms/routes, not the index, because tests mock the index with only a default export.
import { languageFor, routeFor, type Language } from "./sms/routes";
import { ticketText } from "./sms/templates";
import { formatDayTime } from "./format";
import { emailTickets, validEmail } from "./email";
import { newTicketCode, ticketKey, ticketRef, type TicketName } from "./ticketCodes";

const DUPLICATE_KEY = 11000;
const MAX_CODE_RETRIES = 5;

export function backendUrl() {
  return (process.env.TICKETS_BCKEND_URL || "http://localhost:8081").replace(/\/$/, "");
}

/** Public web app that ticket links and QR redirects point at. */
export function webUrl() {
  return (process.env.TICKETS_WEB_URL || "https://tikeventz.com").replace(/\/$/, "");
}

/**
 * The short link in the SMS: the web address of the ticket's own page. The code in it is the ticket's,
 * so every buyer gets a link no one else can guess.
 */
export function ticketLink(ticket: TicketName) {
  return `${webUrl().replace(/^https?:\/\//, "")}/t/${ticketKey(ticket)}`;
}

/** The link in the QR code and, with `showOnly`, in the first SMS version that went out. */
export function validateUrl(key: string, showOnly = false) {
  const base = `${backendUrl()}/tickets/validate/${key}`;
  return showOnly ? `${base}?showOnly=1` : base;
}

/**
 * An internal key, never shown. Random, so tickets issued at the same moment do not compete for it,
 * and far above the numbers of older tickets, which counted up from 10,000,000.
 */
const newTicketNumber = () => crypto.randomInt(1_000_000_000, 2 ** 47);

/** The SMS a buyer gets for a ticket: a short template with the event, category, day, place and their own link. */
export function ticketSms(event: { title?: string; date?: any; location?: string } | null | undefined, ticket: TicketName, ticketPackage: any, language: Language = "fr") {
  return ticketText({
    eventTitle: event?.title,
    ref: ticketRef(ticket),
    link: ticketLink(ticket),
    packageTitle: ticketPackage?.title,
    // Only the date wording follows the buyer's language.
    day: event?.date ? formatDayTime(event.date, language === "fr" || language === "rn" ? "fr-FR" : "en-GB") : undefined,
    venue: event?.location,
  });
}

export function phoneFromPayload(momoPayload: any): string | undefined {
  const partyId = momoPayload?.payer?.partyId;
  return partyId ? String(partyId) : undefined;
}

export function toInternational(phone?: string | null) {
  if (!phone) return undefined;
  const digits = String(phone).replace(/[^\d]/g, "");
  return digits ? `+${digits}` : undefined;
}

export interface IssueOptions {
  quantity: number;
  ticketPackage?: any;
  event?: any;
  momoPayload?: any;
  momoRef?: string;
  /** Phone in MSISDN form, e.g. 250788123456. Defaults to the payer. */
  phone?: string;
  /** Provider-neutral payment details, stored on every ticket. */
  payment?: { provider: string; ref?: string; amount?: number; currency?: string; phone?: string };
  buyer?: { name?: string | null; email?: string | null } | null;
  /** The language the buyer chose on the website; without it, their phone's country decides. */
  language?: string | null;
  complimentary?: boolean;
  note?: string;
}

/**
 * Creates `quantity` tickets, waits for every save, then sends each ticket on its
 * own: by SMS when there is a phone to send to, and by email when the buyer has
 * an address. Returns the saved documents.
 */
export async function issueTickets(options: IssueOptions) {
  const quantity = Math.max(1, Math.floor(Number(options.quantity) || 1));
  const eventDoc = options.event ? await eventModel.findById(options.event) : null;
  const eventId = eventDoc?._id ?? (options.event || undefined);
  const phone = toInternational(options.phone ?? options.payment?.phone ?? phoneFromPayload(options.momoPayload));
  const language = phone ? languageFor(phone) : "fr";
  // Recorded on the ticket so support can see why a buyer got no SMS.
  const smsStatus = !phone ? "none" : routeFor(phone) ? "sent" : "unrouted";

  const saved: any[] = [];
  for (let i = 0; i < quantity; i++) {
    saved.push(await createWithFreshCode({
      ticketPackage: options.ticketPackage,
      event: eventId,
      momoPayload: options.momoPayload,
      momoRef: options.momoRef,
      payment: options.payment,
      buyer: options.buyer || undefined,
      complimentary: Boolean(options.complimentary),
      note: options.note,
      smsStatus,
      phone: phone?.replace(/^\+/, ""),
    }));
  }

  if (phone) {
    for (const ticket of saved) {
      sendMessage(phone, ticketSms(eventDoc, ticket, options.ticketPackage, language), "TIKEVENTZ", { ticket: ticket._id });
    }
  }
  // One email per ticket too. They go through the outbox, so this never waits for a mail server.
  const email = validEmail(options.buyer?.email);
  if (email) await emailTickets(email, saved, eventDoc, { name: options.buyer?.name, phone, language: options.language });

  return saved;
}

async function createWithFreshCode(fields: any) {
  for (let attempt = 0; attempt < MAX_CODE_RETRIES; attempt++) {
    const number = newTicketNumber();
    const code = newTicketCode();
    const qrCode = await QRCode.toDataURL(validateUrl(code));
    try {
      return await createTicket({ number, code, qrCode, ...fields });
    } catch (err: any) {
      if (err?.code !== DUPLICATE_KEY) throw err;
    }
  }
  throw new Error("Could not allocate a unique ticket code");
}
