import { formatDateTime } from "./format";
import { ticketRef } from "./ticketCodes";

export type EmailLanguage = "fr" | "en";

export interface Built {
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; contentType: string; cid: string; content: Buffer }[];
}

const escape = (text: any) => String(text ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

const COPY = {
  fr: {
    hello: (name?: string) => (name ? `Bonjour ${name},` : "Bonjour,"),
    ticketsFor: "Voici vos billets.",
    open: "Ouvrir le billet",
    gate: "Montrez le QR code à l'entrée. Une capture d'écran suffit.",
    once: "Chaque billet a son propre QR code et ne sert qu'une fois. Pour l'offrir à quelqu'un, transférez-lui ce message ou le lien du billet.",
    reply: "Une question ? Répondez simplement à ce message.",
    preheader: "Présentez le QR code à l'entrée.",
    ticketSubject: (ref: string, title: string) => `Votre billet ${ref} pour ${title}`,
    ticketsSubject: (n: number, title: string) => `Vos ${n} billets pour ${title}`,
    resetSubject: "Réinitialisez votre mot de passe TikEventz",
    resetBody: "Ouvrez le lien ci-dessous pour choisir un nouveau mot de passe. Il ne fonctionne qu'une fois et expire dans une heure.",
    resetButton: "Choisir un nouveau mot de passe",
    resetIgnore: "Si vous n'avez rien demandé, ignorez ce message.",
    activeSubject: "Votre compte TikEventz est activé",
    activeBody: "Votre compte a été activé. Vous pouvez maintenant vous connecter.",
    activeButton: "Se connecter",
    signupSubject: "Votre inscription TikEventz est bien reçue",
    signupBody: (org: string) => `Merci${org ? `, ${org}` : ""}. Votre compte attend l'activation par notre équipe. Nous vous écrirons dès qu'il sera actif.`,
    rejectedSubject: (id: string) => `Paiement ${id} non confirmé`,
    rejectedBody: (id: string) => `Le paiement ${id} n'a pas pu être confirmé. Aucun billet n'a été émis. Contactez-nous si vous avez payé.`,
  },
  en: {
    hello: (name?: string) => (name ? `Hello ${name},` : "Hello,"),
    ticketsFor: "Here are your tickets.",
    open: "Open ticket",
    gate: "Show the QR code at the gate. A screenshot works too.",
    once: "Each ticket has its own QR code and works once. To give one to someone, forward them this message or the ticket's link.",
    reply: "Questions? Just reply to this email.",
    preheader: "Show the QR code at the gate.",
    ticketSubject: (ref: string, title: string) => `Your ticket ${ref} for ${title}`,
    ticketsSubject: (n: number, title: string) => `Your ${n} tickets for ${title}`,
    resetSubject: "Reset your TikEventz password",
    resetBody: "Open the link below to choose a new password. It works once and expires in one hour.",
    resetButton: "Choose a new password",
    resetIgnore: "If you did not ask for this, you can ignore the email.",
    activeSubject: "Your TikEventz account is active",
    activeBody: "Your account has been activated. You can now log in.",
    activeButton: "Log in",
    signupSubject: "We received your TikEventz registration",
    signupBody: (org: string) => `Thank you${org ? `, ${org}` : ""}. Your account is waiting for our team to activate it. We will email you as soon as it is active.`,
    rejectedSubject: (id: string) => `Payment ${id} not confirmed`,
    rejectedBody: (id: string) => `Payment ${id} could not be confirmed. No ticket was issued. Contact us if you paid.`,
  },
} as const;

const BRAND = "#7b1fa2";
const INK = "#2d0a3f";
const SOFT = "#6b5a7a";

const button = (label: string, url: string) =>
  `<a href="${escape(url)}" style="background:${BRAND};color:#ffffff;padding:11px 18px;border-radius:8px;text-decoration:none;display:inline-block;font-weight:600">${escape(label)}</a>`;

/** One layout for every email: a brand line, the content, and a quiet footer. Inline styles only, so mail apps keep them. */
function shell(lang: EmailLanguage, o: { preheader: string; body: string; footer?: string[] }) {
  const reply = process.env.EMAIL_REPLY_TO ? COPY[lang].reply : "";
  const foot = [...(o.footer || []), reply].filter(Boolean).map((line) => `<p style="margin:0 0 6px;color:${SOFT};font-size:13px;line-height:1.5">${escape(line)}</p>`).join("");
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>TikEventz</title></head>
<body style="margin:0;padding:0;background:#f6f1f9">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${escape(o.preheader)}</div>
<div style="max-width:560px;margin:0 auto;padding:20px 12px;font-family:Helvetica,Arial,sans-serif;color:${INK}">
  <div style="padding:0 4px 12px;font-size:20px;font-weight:700;color:${INK}">Tik<span style="color:${BRAND}">Eventz</span></div>
  <div style="background:#ffffff;border-radius:12px;padding:22px 20px;border:1px solid #e6dcee">${o.body}</div>
  <div style="padding:14px 4px 0">${foot}</div>
</div></body></html>`;
}

const p = (html: string, extra = "") => `<p style="margin:0 0 16px;line-height:1.55;${extra}">${html}</p>`;

interface TicketEmailInput {
  tickets: any[];
  event: { title?: string; date?: any; location?: string } | null;
  name?: string | null;
  language: EmailLanguage;
  /** Where the buyer opens a ticket: `${web}/tickets/CODE?showOnly=1`. */
  linkFor: (ticket: any) => string;
}

/** One email for the whole order: the event once, then each ticket with its own QR code and link. */
export function ticketsEmail({ tickets, event, name, language: lang, linkFor }: TicketEmailInput): Built {
  const t = COPY[lang];
  const title = event?.title || "TikEventz";
  const when = event?.date ? formatDateTime(event.date, lang === "fr" ? "fr-FR" : "en-GB") : "";
  const where = [when, event?.location].filter(Boolean).join(" · ");
  const attachments: NonNullable<Built["attachments"]> = [];

  const cards = tickets.map((ticket, i) => {
    const ref = ticketRef(ticket);
    const m = typeof ticket.qrCode === "string" && /^data:image\/png;base64,/.test(ticket.qrCode) ? ticket.qrCode.slice("data:image/png;base64,".length) : null;
    const cid = `qr-${i + 1}`;
    if (m) attachments.push({ filename: `ticket-${ref}.png`, contentType: "image/png", cid, content: Buffer.from(m, "base64") });
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e6dcee;border-radius:12px;margin:0 0 14px"><tr><td style="padding:16px">
      <div style="font-size:12px;letter-spacing:.05em;text-transform:uppercase;color:${SOFT}">${escape(ticket.ticketPackage?.title || "")}</div>
      <div style="font-family:'Courier New',monospace;font-size:26px;font-weight:700;letter-spacing:.06em;margin:4px 0 12px">${escape(ref)}</div>
      ${m ? `<img src="cid:${cid}" width="180" height="180" alt="QR ${escape(ref)}" style="display:block;width:180px;height:180px;background:#ffffff;border-radius:8px;margin:0 0 14px">` : ""}
      ${button(t.open, linkFor(ticket))}
    </td></tr></table>`;
  });

  const body = `
    <h1 style="margin:0 0 6px;font-size:22px;line-height:1.25">${escape(title)}</h1>
    ${where ? p(escape(where), `color:${SOFT};margin-bottom:18px`) : ""}
    ${p(`${escape(t.hello(name || undefined))} ${escape(t.ticketsFor)}`)}
    ${cards.join("")}
    ${p(escape(t.gate), "font-weight:600;margin-top:18px")}`;

  const text = [
    title,
    where,
    "",
    `${t.hello(name || undefined)} ${t.ticketsFor}`,
    "",
    ...tickets.flatMap((ticket) => [`${ticket.ticketPackage?.title ? `${ticket.ticketPackage.title} - ` : ""}${ticketRef(ticket)}`, linkFor(ticket), ""]),
    t.gate,
    t.once,
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n");

  return {
    subject: tickets.length === 1 ? t.ticketSubject(ticketRef(tickets[0]), title) : t.ticketsSubject(tickets.length, title),
    text,
    html: shell(lang, { preheader: t.preheader, body, footer: [t.once] }),
    attachments,
  };
}

export function resetEmail(lang: EmailLanguage, link: string): Built {
  const t = COPY[lang];
  return {
    subject: t.resetSubject,
    text: `${t.resetBody}\n${link}\n\n${t.resetIgnore}`,
    html: shell(lang, { preheader: t.resetBody, body: `${p(escape(t.resetBody))}${p(button(t.resetButton, link))}`, footer: [t.resetIgnore] }),
  };
}

export function activatedEmail(lang: EmailLanguage, link: string): Built {
  const t = COPY[lang];
  return {
    subject: t.activeSubject,
    text: `${t.activeBody}\n${link}`,
    html: shell(lang, { preheader: t.activeBody, body: `${p(escape(t.activeBody))}${p(button(t.activeButton, link))}` }),
  };
}

export function signupReceivedEmail(lang: EmailLanguage, organisation: string): Built {
  const t = COPY[lang];
  const body = t.signupBody(organisation);
  return { subject: t.signupSubject, text: body, html: shell(lang, { preheader: body, body: p(escape(body)) }) };
}

/** For the platform's admins: someone signed up and waits to be activated. */
export function newSignupEmail(a: { organisation?: string; name: string; email: string; phone?: string }, link: string): Built {
  const rows = [["Organisation", a.organisation], ["Name", a.name], ["Email", a.email], ["Phone", a.phone]].filter(([, v]) => v) as [string, string][];
  const subject = `New organiser waiting: ${a.organisation || a.name}`;
  return {
    subject,
    text: `${subject}\n${rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\nActivate it here: ${link}`,
    html: shell("en", {
      preheader: subject,
      body: `${p("A new organiser has signed up and is waiting to be activated.")}${rows.map(([k, v]) => p(`<span style="color:${SOFT}">${escape(k)}</span><br><strong>${escape(v)}</strong>`, "margin-bottom:10px")).join("")}${p(button("Review accounts", link), "margin-top:18px")}`,
    }),
  };
}

export function paymentRejectedEmail(lang: EmailLanguage, transactionId: string): Built {
  const t = COPY[lang];
  const body = t.rejectedBody(transactionId);
  return { subject: t.rejectedSubject(transactionId), text: body, html: shell(lang, { preheader: body, body: p(escape(body)) }) };
}

