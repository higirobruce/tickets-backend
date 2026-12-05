import fs from "fs";
import path from "path";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import sharp from "sharp";
import { readBadgePhoto } from "./badgePhotos";
import { currentLocale, tr } from "./i18n";
import { DEFAULT_ZONES, IN_HOUSE } from "./badges";

/** One badge as it is drawn: everything already worked out. */
export interface BadgeArt {
  eventTitle: string;
  day: string;
  venue: string;
  name: string;
  organisation: string;
  zones: string[];
  roleLabel: string;
  color: string;
  ink: string;
  staffId: string;
  /** What the QR holds. */
  link: string;
  photo?: string | null;
}

export type BadgeLayout = "single" | "sheet";

const mm = (v: number) => (v * 72) / 25.4;
const CARD = { w: 54, h: 85.6 }; // CR80, upright
const BLEED = 3;
const PLUM = "#2D0A3F";
const LOGO = "#6B1B6B";
const GOLD = "#F5A623";
const PAPER = "#F4F1FA";
const LINE = "#E3DCEE";
const MUTED = "#7A6B8C";

const FONT_FILES = { regular: "Poppins-Regular.ttf", semibold: "Poppins-SemiBold.ttf", bold: "Poppins-Bold.ttf" } as const;

/** The folder with the typeface, found both when running from source and from the compiled `dist`. */
function fontFolder() {
  return [path.join(__dirname, "..", "assets", "fonts"), path.join(__dirname, "..", "..", "assets", "fonts")].find((dir) => fs.existsSync(path.join(dir, FONT_FILES.bold)));
}

export function loadFonts(doc: PDFKit.PDFDocument) {
  const dir = fontFolder();
  if (!dir) return { regular: "Helvetica", semibold: "Helvetica-Bold", bold: "Helvetica-Bold" };
  doc.registerFont("Poppins", path.join(dir, FONT_FILES.regular));
  doc.registerFont("Poppins-SemiBold", path.join(dir, FONT_FILES.semibold));
  doc.registerFont("Poppins-Bold", path.join(dir, FONT_FILES.bold));
  return { regular: "Poppins", semibold: "Poppins-SemiBold", bold: "Poppins-Bold" };
}

/** Text of one line, made smaller until it fits `width`, then cut with an ellipsis if still too long. */
export function oneLine(doc: PDFKit.PDFDocument, font: string, text: string, x: number, y: number, width: number, size: number, min: number, options: PDFKit.Mixins.TextOptions = {}) {
  let s = size;
  doc.font(font).fontSize(s);
  while (doc.widthOfString(text) > width && s > min) doc.fontSize((s -= 0.25));
  doc.text(text, x, y, { width, height: s * 1.4, ellipsis: true, lineBreak: false, ...options });
}

/** A name over up to two lines in the box, as large as will fit. */
export function nameBox(doc: PDFKit.PDFDocument, font: string, text: string, x: number, y: number, width: number, height: number, size: number, min: number) {
  let s = size;
  doc.font(font).fontSize(s);
  const longestWord = () => Math.max(...text.split(" ").map((w) => doc.widthOfString(w)));
  while ((doc.heightOfString(text, { width, align: "center" }) > height || longestWord() > width) && s > min) doc.fontSize((s -= 0.25));
  const h = Math.min(doc.heightOfString(text, { width, align: "center" }), height);
  doc.text(text, x, y + (height - h) / 2, { width, height, align: "center", ellipsis: true });
}

const hexagon = (cx: number, cy: number, r: number): [number, number][] =>
  [0, 1, 2, 3, 4, 5].map((k) => {
    const a = ((-90 + 60 * k) * Math.PI) / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  });

/**
 * Draws one badge with its top left corner at (ox, oy), in points. `bleed` pushes the colour of the
 * header and the band beyond the edge, for cards that are cut from a larger sheet.
 */
function drawBadge(doc: PDFKit.PDFDocument, f: ReturnType<typeof loadFonts>, ox: number, oy: number, art: BadgeArt, photo: Buffer | null, qr: { size: number; data: Uint8Array }, bleed = 0) {
  const w = mm(CARD.w);
  const h = mm(CARD.h);
  const b = mm(bleed);
  const X = (v: number) => ox + mm(v);
  const Y = (v: number) => oy + mm(v);

  // Card and its two bands, which run to the edge of the paper when there is a bleed
  doc.rect(ox - b, oy - b, w + 2 * b, h + 2 * b).fill(PAPER);
  doc.rect(ox - b, oy - b, w + 2 * b, mm(25) + b).fill(PLUM);
  doc.rect(ox - b, Y(72), w + 2 * b, mm(CARD.h - 72) + b).fill(art.color);

  // The slot for the lanyard
  doc.roundedRect(X(21), Y(3), mm(12), mm(2.2), mm(1.1)).fill(PAPER);

  // Brand and date
  doc.roundedRect(X(4), Y(7.6), mm(17.5), mm(4.8), mm(0.8)).fill(LOGO);
  doc.roundedRect(X(4.7), Y(8.3), mm(5.4), mm(3.4), mm(0.5)).fill(GOLD);
  doc.fillColor(PLUM).font(f.bold).fontSize(6).text("Tik", X(4.7), Y(8.75), { width: mm(5.4), align: "center", lineBreak: false });
  doc.fillColor("#FFFFFF").font(f.bold).fontSize(6).text("Eventz", X(10.5), Y(8.75), { width: mm(10.5), lineBreak: false });
  const chip = Math.min(mm(24), doc.font(f.bold).fontSize(5.5).widthOfString(art.day) + mm(4));
  doc.roundedRect(X(50) - chip, Y(7.6), chip, mm(4.8), mm(2.4)).fill(GOLD);
  doc.fillColor(PLUM).font(f.bold).fontSize(5.5).text(art.day, X(50) - chip, Y(8.95), { width: chip, align: "center", lineBreak: false });

  // The event
  doc.fillColor("#FFFFFF");
  oneLine(doc, f.bold, art.eventTitle, X(4), Y(14.2), mm(46), 10.5, 6.5);
  doc.fillColor("#CDB8E0");
  oneLine(doc, f.regular, art.venue, X(4), Y(20.3), mm(46), 5.5, 4.5);

  // The photo in its hexagon, edged in the role's colour
  const hex = hexagon(X(15.5), Y(38), mm(11));
  doc.polygon(...hex).fill("#E5E0F0");
  if (photo) {
    doc.save();
    doc.polygon(...hex).clip();
    doc.image(photo, X(15.5) - mm(11), Y(38) - mm(11), { width: mm(22), height: mm(22) });
    doc.restore();
  } else {
    doc.fillColor(MUTED).font(f.semibold).fontSize(5).text(tr("PHOTO"), X(15.5) - mm(8), Y(38) - mm(1), { width: mm(16), align: "center", lineBreak: false });
  }
  doc.polygon(...hex).lineWidth(mm(1.1)).lineJoin("miter").stroke(art.color);

  // The QR code, drawn as shapes so it prints sharp
  doc.roundedRect(X(32.5), Y(26.5), mm(17.5), mm(17.5), mm(1.5)).lineWidth(0.5).fillAndStroke("#FFFFFF", LINE);
  const cell = mm(14.5) / qr.size;
  doc.fillColor("#1A0B2E");
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.data[r * qr.size + c]) doc.rect(X(34) + c * cell, Y(28) + r * cell, cell + 0.2, cell + 0.2).fill();
    }
  }
  doc.fillColor(MUTED).font(f.bold).fontSize(3.8);
  oneLine(doc, f.bold, tr("SCAN TO VERIFY"), X(31.5), Y(45), mm(19.5), 3.8, 2.8, { align: "center", characterSpacing: 0.3 });

  // The person
  doc.fillColor(PLUM);
  nameBox(doc, f.bold, art.name, X(3), Y(49.5), mm(48), mm(9), 11, 7);
  // Only the server's own word is translated; an organisation typed by a person stays as typed.
  const org = art.organisation === IN_HOUSE ? tr(IN_HOUSE) : art.organisation;
  doc.font(f.semibold).fontSize(5.5);
  const pill = Math.min(mm(46), doc.widthOfString(org) + mm(8));
  doc.roundedRect(X(27) - pill / 2, Y(59.4), pill, mm(5), mm(2.5)).lineWidth(0.4).fillAndStroke("#FFFFFF", LINE);
  doc.circle(X(27) - pill / 2 + mm(2.6), Y(61.9), mm(0.9)).fill(LOGO);
  doc.fillColor(PLUM);
  oneLine(doc, f.semibold, org, X(27) - pill / 2 + mm(4.5), Y(60.9), pill - mm(6), 5.5, 4.5);
  doc.fillColor(MUTED).font(f.regular).fontSize(4.8).text(tr("Access: {zones}", { zones: art.zones.map((zone) => (DEFAULT_ZONES.has(zone) ? tr(zone) : zone)).join(", ") || tr("none") }), X(3), Y(66.4), { width: mm(48), height: mm(5), align: "center", ellipsis: true });

  // The role band
  doc.fillColor(art.ink);
  oneLine(doc, f.bold, tr(art.roleLabel).toLocaleUpperCase(currentLocale()), X(3), Y(74.6), mm(48), 12.5, 8, { align: "center", characterSpacing: 0.6 });
  doc.fillColor(art.ink).opacity(0.85);
  doc.font(f.semibold).fontSize(5.2).text(tr("ID {id}", { id: art.staffId }), X(3), Y(81.4), { width: mm(48), align: "center", lineBreak: false });
  doc.opacity(1);
}

/** Short lines at a card's four corners, outside it, to cut by. */
function cropMarks(doc: PDFKit.PDFDocument, ox: number, oy: number) {
  const w = mm(CARD.w);
  const h = mm(CARD.h);
  const gap = mm(0.8);
  const len = mm(2);
  doc.lineWidth(0.25).strokeColor("#666666");
  for (const [x, y, dx, dy] of [[ox, oy, -1, -1], [ox + w, oy, 1, -1], [ox, oy + h, -1, 1], [ox + w, oy + h, 1, 1]] as const) {
    doc.moveTo(x + dx * gap, y).lineTo(x + dx * (gap + len), y).stroke();
    doc.moveTo(x, y + dy * gap).lineTo(x, y + dy * (gap + len)).stroke();
  }
}

/** A photo made small enough for print, so a few hundred badges do not make a huge file. */
async function printPhoto(name?: string | null) {
  const file = await readBadgePhoto(name);
  return file ? sharp(file).resize(360, 360).jpeg({ quality: 80 }).toBuffer().catch(() => null) : null;
}

/**
 * Print-ready badges: "single" is one card to a page with a 3 mm bleed, "sheet" is nine to an A4 page
 * with cut marks. Returns the PDF.
 */
export async function renderBadges(badges: BadgeArt[], layout: BadgeLayout, title: string): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false, margin: 0, info: { Title: title, Author: "TikEventz", Creator: "TikEventz" } });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))));
  const f = loadFonts(doc);

  const prepared = [];
  for (const art of badges) {
    const qr = QRCode.create(art.link, { errorCorrectionLevel: "M" }).modules;
    prepared.push({ art, photo: await printPhoto(art.photo), qr: { size: qr.size, data: qr.data as unknown as Uint8Array } });
  }

  if (layout === "single") {
    const pw = mm(CARD.w + 2 * BLEED);
    const ph = mm(CARD.h + 2 * BLEED);
    for (const item of prepared) {
      doc.addPage({ size: [pw, ph], margin: 0 });
      const b = mm(BLEED);
      // The page's own boxes, so the printer knows where to cut and how far the colour runs
      (doc.page.dictionary as any).data.TrimBox = [b, b, pw - b, ph - b];
      (doc.page.dictionary as any).data.BleedBox = [0, 0, pw, ph];
      drawBadge(doc, f, b, b, item.art, item.photo, item.qr, BLEED);
    }
  } else {
    const [cols, rows, gap] = [3, 3, 6];
    const left = (210 - (cols * CARD.w + (cols - 1) * gap)) / 2;
    const top = (297 - (rows * CARD.h + (rows - 1) * gap)) / 2;
    const perPage = cols * rows;
    const pages = Math.max(1, Math.ceil(prepared.length / perPage));
    for (let p = 0; p < pages; p++) {
      doc.addPage({ size: "A4", margin: 0 });
      prepared.slice(p * perPage, (p + 1) * perPage).forEach((item, i) => {
        const ox = mm(left + (i % cols) * (CARD.w + gap));
        const oy = mm(top + Math.floor(i / cols) * (CARD.h + gap));
        drawBadge(doc, f, ox, oy, item.art, item.photo, item.qr, 0);
        cropMarks(doc, ox, oy);
      });
      doc.fillColor(MUTED).font(f.regular).fontSize(6).text(tr("{title} · page {page} of {pages}", { title, page: p + 1, pages }), mm(10), mm(290), { width: mm(190), align: "center", lineBreak: false });
    }
  }
  doc.end();
  return done;
}
