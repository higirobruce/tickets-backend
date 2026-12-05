import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { loadFonts, nameBox, oneLine } from "./badgePdf";
import { formatDateTime } from "./format";
import { ticketKey, ticketRef } from "./ticketCodes";
import { validateUrl } from "./tickets";
import { currentLocale, tr } from "./i18n";

/** One ticket as it is printed: everything already worked out. */
export interface TicketArt {
  title: string;
  /** The part of the event's title after a dash, set smaller under it. */
  subtitle: string;
  when: string;
  venue: string;
  /** Who a complimentary ticket is for, e.g. a sponsor. */
  name: string;
  code: string;
  packageTitle: string;
  /** What the QR holds: the same as on the buyer's phone. */
  link: string;
}

export const MAX_PRINT_TICKETS = 400;

const mm = (v: number) => (v * 72) / 25.4;
const PAGE = { w: mm(210), h: mm(297) };
const CELL = { w: PAGE.w / 2, h: PAGE.h / 2 }; // A6, upright
const PER_PAGE = 4;
const QR_SIZE = mm(38);
const PLUM = "#2D0A3F";
const PALE = "#F2EEF6";
const FAINT = "#9B93A3";

export function ticketArt(event: any, ticket: any): TicketArt {
  const [title, ...rest] = String(event.title).split(/\s+[-–—]\s+/);
  return {
    title,
    subtitle: rest.join(" - "),
    when: formatDateTime(event.date, currentLocale()),
    venue: event.location || "",
    name: String(ticket.note || ticket.buyer?.name || "").trim(),
    code: ticketRef(ticket),
    packageTitle: ticket.ticketPackage?.title || "",
    link: validateUrl(ticketKey(ticket)),
  };
}

/** Draws one ticket in the A6 cell whose top left corner is (ox, oy), in points. */
function drawTicket(doc: PDFKit.PDFDocument, f: ReturnType<typeof loadFonts>, ox: number, oy: number, art: TicketArt) {
  const margin = mm(8);
  const x = ox + margin;
  const width = CELL.w - 2 * margin;
  const centred = { align: "center" as const };

  // The event
  doc.roundedRect(x, oy + margin, width, 106, 8).fill(PLUM);
  const inside = { x: x + 14, width: width - 28 };
  doc.fillColor("#CDB8E0");
  oneLine(doc, f.regular, tr("TikEventz ticket"), inside.x, oy + margin + 12, inside.width, 8, 8);
  doc.fillColor("#FFFFFF");
  oneLine(doc, f.bold, art.title, inside.x, oy + margin + 28, inside.width, 17, 10);
  if (art.subtitle) oneLine(doc, f.bold, art.subtitle, inside.x, oy + margin + 51, inside.width, 13, 9);
  doc.fillColor("#E7DCF0");
  oneLine(doc, f.regular, art.when, inside.x, oy + margin + (art.subtitle ? 73 : 58), inside.width, 9, 7.5);
  oneLine(doc, f.regular, art.venue, inside.x, oy + margin + (art.subtitle ? 87 : 74), inside.width, 9, 7);

  // Who it is for
  let top = oy + margin + 114;
  if (art.name) {
    doc.roundedRect(x, top, width, 44, 8).fill(PALE);
    doc.fillColor(PLUM);
    nameBox(doc, f.bold, art.name, x + 10, top + 5, width - 20, 34, 17, 9);
  } else {
    top -= 22; // nothing to name: the rest moves up to the middle
  }

  // The QR code, drawn as shapes so it prints sharp
  const qr = QRCode.create(art.link, { errorCorrectionLevel: "M" }).modules;
  const cell = QR_SIZE / qr.size;
  const left = ox + (CELL.w - QR_SIZE) / 2;
  const qrTop = top + 55;
  doc.fillColor("#000000");
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.data[r * qr.size + c]) doc.rect(left + c * cell, qrTop + r * cell, cell + 0.2, cell + 0.2).fill();
    }
  }

  let y = qrTop + QR_SIZE + 8;
  doc.fillColor(FAINT);
  oneLine(doc, f.regular, tr("Ticket code"), x, y, width, 8, 8, centred);
  doc.fillColor(PLUM);
  oneLine(doc, f.bold, art.code, x, y + 11, width, 23, 16, centred);
  y += 44;
  doc.fillColor(FAINT);
  oneLine(doc, f.regular, tr("Package"), x, y, width, 8, 8, centred);
  doc.fillColor(PLUM);
  oneLine(doc, f.bold, art.packageTitle, x, y + 11, width, 13, 9, centred);
  y += 33;
  doc.roundedRect(ox + CELL.w / 2 - 32, y, 64, 18, 9).fill("#DDF3E4");
  doc.fillColor("#1E7A3C");
  oneLine(doc, f.bold, tr("Valid"), ox + CELL.w / 2 - 32, y + 4.5, 64, 8.5, 8.5, centred);
}

/** The two dotted lines to cut along. */
function cutLines(doc: PDFKit.PDFDocument, f: ReturnType<typeof loadFonts>) {
  doc.save();
  doc.lineWidth(0.6).strokeColor(FAINT).dash(1, { space: 3 });
  doc.moveTo(CELL.w, 0).lineTo(CELL.w, PAGE.h).stroke();
  doc.moveTo(0, CELL.h).lineTo(PAGE.w, CELL.h).stroke();
  doc.restore();
  doc.fillColor(FAINT);
  oneLine(doc, f.regular, tr("cut"), CELL.w + 3, mm(4), 28, 5, 5);
  oneLine(doc, f.regular, tr("cut"), mm(4), CELL.h - 8, 28, 5, 5);
}

/** Tickets on A4 pages, four to a page (two across, two down) with nothing between them. Returns the PDF. */
export async function renderTicketSheets(tickets: TicketArt[], title: string): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Title: title, Author: "TikEventz", Creator: "TikEventz" } });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
  const f = loadFonts(doc);

  for (let start = 0; start < tickets.length; start += PER_PAGE) {
    doc.addPage({ size: "A4", margin: 0 });
    tickets.slice(start, start + PER_PAGE).forEach((art, i) => drawTicket(doc, f, (i % 2) * CELL.w, Math.floor(i / 2) * CELL.h, art));
    cutLines(doc, f);
  }
  doc.end();
  return done;
}
