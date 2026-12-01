import type { Language } from "./routes";

export interface TicketTextParams {
  eventTitle?: string;
  /** The ticket code as people read it. */
  ref: string;
  link: string;
  packageTitle?: string;
  price?: number;
  currency?: string;
}

/** Ticket SMS body per language; `rw` is the original text byte-for-byte. */
export function ticketText(lang: Language, p: TicketTextParams): string {
  const currency = p.currency || "BIF";
  const pkg = p.packageTitle ?? "";
  if (lang === "rw") {
    const greeting = p.eventTitle ? `Ikaze mu gitaramo ${p.eventTitle}.` : "Ikaze.";
    const price = p.price != null ? ` - igura ${p.price} ${currency}` : "";
    return `${greeting} Itike yanyu ${p.ref} mwayibona aha ${p.link}. Mwaguze ${pkg} ticket${price}`;
  }
  const price = p.price != null ? ` - ${p.price} ${currency}` : "";
  if (lang === "en") {
    return `Welcome to ${p.eventTitle ?? ""}. Your ticket ${p.ref} is here ${p.link}. You bought ${pkg}${price}`;
  }
  // Kirundi has no template yet; Burundi buyers read French.
  return `Bienvenue à ${p.eventTitle ?? ""}. Votre billet ${p.ref} est ici ${p.link}. Vous avez acheté ${pkg}${price}`;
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
