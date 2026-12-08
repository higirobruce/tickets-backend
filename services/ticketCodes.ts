import crypto from "crypto";

/** Crockford's Base32: digits and capitals without I, L, O and U, which are easy to misread. */
export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 8;
const CODE = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`);

/** A new random ticket code. It always holds a letter, so it is never taken for an old ticket number. */
export function newTicketCode(): string {
  for (;;) {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (!/^\d+$/.test(code)) return code;
  }
}

export interface TicketName {
  code?: string | null;
  number?: number | null;
}

/** What names a ticket in a web address: its code, or the number of a ticket sold before codes. */
export const ticketKey = (ticket: TicketName) => ticket.code || String(ticket.number);

/** What people read and type: "K7QM-3FXD", or the number of an older ticket. */
export const ticketRef = (ticket: TicketName) =>
  ticket.code ? `${ticket.code.slice(0, 4)}-${ticket.code.slice(4)}` : String(ticket.number);

/**
 * The query for a ticket someone typed, scanned or opened; null when the text cannot be a ticket.
 * Any case, with or without hyphens and spaces; O reads as 0, I and L as 1.
 * Older tickets answer to their number. A ticket with a code never does.
 */
export function ticketQuery(typed: string) {
  const text = String(typed).toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (/^\d{1,15}$/.test(text)) return { number: Number(text), code: { $exists: false } };
  return CODE.test(text) ? { code: text } : null;
}

/** Accepts what the gate types, or the full link encoded in the QR code. */
export function keyFromScan(text: string) {
  const link = text.match(/\/tickets\/(?:(?:validate|show|byNumber)\/)?([^/?#]+)/);
  return link ? link[1] : text.trim();
}
