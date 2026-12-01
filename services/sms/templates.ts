import type { Language } from "./routes";

export interface TicketTextParams {
  eventTitle?: string;
  /** The ticket code as people read it. */
  ref: string;
  link: string;
  packageTitle?: string;
  price?: number;
  currency?: string;
  /** The event's day and place, already as short text. */
  day?: string;
  venue?: string;
}

/** Long names are cut so the message stays short: one SMS is 160 characters. */
export function clip(text: string | undefined, max: number) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 2).trimEnd()}..` : t;
}

/**
 * Ticket SMS body per language. Burundi (fr, rn) and English buyers get the same short layout with a link
 * to their own ticket; `rw` is the original text byte-for-byte.
 */
export function ticketText(lang: Language, p: TicketTextParams): string {
  const currency = p.currency || "BIF";
  const pkg = p.packageTitle ?? "";
  const event = clip(p.eventTitle, 32);
  const where = [p.day, clip(p.venue, 28)].filter(Boolean).join(", ");
  if (lang === "en") {
    return [`${event} ticket confirmed`, `Ticket: ${p.ref}`, `Category: ${clip(pkg, 16)}`, where, `QR: ${p.link}`, "Show at gate. Don't share."].filter(Boolean).join("\n");
  }
  if (lang === "fr" || lang === "rn") {
    // Kirundi has no template yet; Burundi buyers read French. Only characters a basic SMS can hold.
    return [`Billet confirmé: ${event}`, `Billet: ${p.ref}`, `Catégorie: ${clip(pkg, 16)}`, where, `QR: ${p.link}`, "Montrez ce QR. Ne partagez pas."].filter(Boolean).join("\n");
  }
  if (lang === "rw") {
    const greeting = p.eventTitle ? `Ikaze mu gitaramo ${p.eventTitle}.` : "Ikaze.";
    const price = p.price != null ? ` - igura ${p.price} ${currency}` : "";
    return `${greeting} Itike yanyu ${p.ref} mwayibona aha ${p.link}. Mwaguze ${pkg} ticket${price}`;
  }
  return ticketText("en", p);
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
