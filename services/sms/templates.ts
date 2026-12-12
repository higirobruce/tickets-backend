import type { Language } from "./routes";

export interface TicketTextParams {
  eventTitle?: string;
  /** The ticket code as people read it. */
  ref: string;
  link: string;
  packageTitle?: string;
  /** The event's day and start time, already as short text. */
  day?: string;
  venue?: string;
}

/** Long names are cut so the message stays short: one SMS is 160 characters. */
export function clip(text: string | undefined, max: number) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 2).trimEnd()}..` : t;
}

/**
 * The ticket SMS: only what the holder needs, one item to a line and no wording around it, so it reads the
 * same in every language and always fits one SMS (at most about 145 characters). The link opens the ticket
 * with its QR code. Only basic characters, since one other makes the whole message Unicode (70 per SMS).
 */
export function ticketText(p: TicketTextParams): string {
  return [clip(p.eventTitle, 40), clip(p.packageTitle, 20), p.ref, p.day, clip(p.venue, 28), p.link].filter(Boolean).join("\n");
}

// What a basic (GSM 03.38) SMS can hold; one character outside it makes the whole message Unicode.
const BASIC = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const EXTENDED = "^{}\\[~]|€"; // each takes two places

/** How many characters and how many SMS a text takes: 160 in one basic SMS (70 if Unicode), less when joined. */
export function smsSize(text: string) {
  const unicode = [...text].some((c) => !BASIC.includes(c) && !EXTENDED.includes(c));
  const characters = unicode ? [...text].length : [...text].reduce((n, c) => n + (EXTENDED.includes(c) ? 2 : 1), 0);
  const [one, part] = unicode ? [70, 67] : [160, 153];
  return { characters, unicode, perMessage: one, messages: characters <= one ? 1 : Math.ceil(characters / part) };
}

export function accountActiveText(lang: Language, link: string) {
  // Burundi accounts read French; anyone else gets English.
  return lang === "fr" || lang === "rn"
    ? `Votre compte TikEventz est activé. Connectez-vous : ${link}`
    : `Your TikEventz account is active. Log in: ${link}`;
}

export function paymentRejectedText(lang: Language, transactionId: string) {
  return lang === "fr" || lang === "rn"
    ? `TikEventz : le paiement ${transactionId} n'a pas pu être confirmé. Aucun billet n'a été émis. Contactez-nous si vous avez payé.`
    : `TikEventz: payment ${transactionId} could not be confirmed. No ticket was issued. Contact us if you paid.`;
}

/** Complimentary tickets the organiser cancelled. */
export function ticketsCancelledText(lang: Language, eventTitle: string | undefined, refs: string[]) {
  const fr = lang === "fr" || lang === "rn";
  const which = refs.length <= 3 ? refs.join(", ") : `${refs.length} ${fr ? "billets" : "tickets"}`;
  const title = clip(eventTitle, 30);
  return fr
    ? `TikEventz : ${refs.length === 1 ? "billet annulé" : "billets annulés"} pour ${title}. Non valable : ${which}. Contactez l'organisateur pour toute question.`
    : `TikEventz: ${refs.length === 1 ? "ticket" : "tickets"} cancelled for ${title}. No longer valid: ${which}. Contact the organiser if you have a question.`;
}

/** A reversed payment: which tickets stopped working. No refund is promised, since TikEventz moves no money. */
export function paymentReversedText(lang: Language, eventTitle: string | undefined, refs: string[]) {
  const fr = lang === "fr" || lang === "rn";
  const which = refs.length <= 3 ? refs.join(", ") : `${refs.length} ${fr ? "billets" : "tickets"}`;
  const title = clip(eventTitle, 30);
  return fr
    ? `TikEventz : paiement annulé pour ${title}. Billets non valables : ${which}. Contactez-nous pour toute question.`
    : `TikEventz: payment reversed for ${title}. No longer valid: ${which}. Contact us if you have a question.`;
}
