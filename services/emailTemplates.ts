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
    ticketFor: "Voici votre billet.",
    open: "Ouvrir le billet",
    gate: "Montrez le QR code à l'entrée. Une capture d'écran suffit.",
    once: "Ce billet ne sert qu'une fois. Pour l'offrir à quelqu'un, transférez-lui ce message ou le lien du billet.",
    reply: "Une question ? Répondez simplement à ce message.",
    preheader: "Présentez le QR code à l'entrée.",
    ticketSubject: (ref: string, title: string) => `Votre billet ${ref} pour ${title}`,
    resetSubject: "Réinitialisez votre mot de passe TikEventz",
    resetBody: "Ouvrez le lien ci-dessous pour choisir un nouveau mot de passe. Il ne fonctionne qu'une fois et expire dans une heure.",
    resetButton: "Choisir un nouveau mot de passe",
    resetIgnore: "Si vous n'avez rien demandé, ignorez ce message.",
    changedSubject: "Votre mot de passe TikEventz a été changé",
    changedBody: "Un administrateur a défini un nouveau mot de passe pour votre compte TikEventz. L'ancien ne fonctionne plus et vous avez été déconnecté. Connectez-vous avec le nouveau mot de passe qu'on vous a communiqué.",
    changedIgnore: "Vous n'attendiez pas ce changement ? Contactez TikEventz.",
    activeSubject: "Votre compte TikEventz est activé",
    activeBody: "Votre compte a été activé. Vous pouvez maintenant vous connecter.",
    activeButton: "Se connecter",
    inviteSubject: "Votre accès à TikEventz",
    inviteBody: "Un accès à la plateforme TikEventz vous a été créé. Choisissez votre mot de passe pour commencer. Le lien ne fonctionne qu'une fois et expire dans 48 heures.",
    inviteButton: "Choisir mon mot de passe",
    inviteIgnore: "Si vous n'attendiez pas ce message, ignorez-le.",
    signupSubject: "Votre inscription TikEventz est bien reçue",
    signupBody: (org: string) => `Merci${org ? `, ${org}` : ""}. Votre compte attend l'activation par notre équipe. Nous vous écrirons dès qu'il sera actif.`,
    rejectedSubject: (id: string) => `Paiement ${id} non confirmé`,
    rejectedBody: (id: string) => `Le paiement ${id} n'a pas pu être confirmé. Aucun billet n'a été émis. Contactez-nous si vous avez payé.`,
    reversedSubject: (title: string) => `Billets annulés : ${title}`,
    reversedBody: (id: string, title: string) => `Le paiement ${id} pour ${title} a été annulé. Les billets ci-dessous ne sont plus valables et ne seront pas acceptés à l'entrée.`,
    reversedAsk: "Une question ? Contactez-nous.",
    cancelledSubject: (title: string, n: number) => `${n === 1 ? "Billet annulé" : "Billets annulés"} : ${title}`,
    cancelledBody: (title: string, n: number) => n === 1
      ? `L'organisateur a annulé un billet pour ${title}. Le billet ci-dessous n'est plus valable et ne sera pas accepté à l'entrée.`
      : `L'organisateur a annulé des billets pour ${title}. Les billets ci-dessous ne sont plus valables et ne seront pas acceptés à l'entrée.`,
    cancelledAsk: "Une question ? Contactez l'organisateur.",
    newSubject: (who: string) => `Nouvel organisateur en attente : ${who}`,
    newBody: "Un nouvel organisateur s'est inscrit et attend son activation.",
    newButton: "Voir les comptes",
    newHere: "Activez-le ici :",
    organisation: "Organisation",
    name: "Nom",
    email: "E-mail",
    phone: "Téléphone",
    colon: " :",
  },
  en: {
    hello: (name?: string) => (name ? `Hello ${name},` : "Hello,"),
    ticketFor: "Here is your ticket.",
    open: "Open ticket",
    gate: "Show the QR code at the gate. A screenshot works too.",
    once: "This ticket works once. To give it to someone, forward them this email or the ticket's link.",
    reply: "Questions? Just reply to this email.",
    preheader: "Show the QR code at the gate.",
    ticketSubject: (ref: string, title: string) => `Your ticket ${ref} for ${title}`,
    resetSubject: "Reset your TikEventz password",
    resetBody: "Open the link below to choose a new password. It works once and expires in one hour.",
    resetButton: "Choose a new password",
    resetIgnore: "If you did not ask for this, you can ignore the email.",
    changedSubject: "Your TikEventz password was changed",
    changedBody: "An administrator has set a new password for your TikEventz account. The old one no longer works and you have been signed out. Log in with the new password you were given.",
    changedIgnore: "Were you not expecting this change? Contact TikEventz.",
    activeSubject: "Your TikEventz account is active",
    activeBody: "Your account has been activated. You can now log in.",
    activeButton: "Log in",
    inviteSubject: "Your TikEventz access",
    inviteBody: "You have been given access to the TikEventz platform. Choose your password to start. The link works once and expires in 48 hours.",
    inviteButton: "Choose my password",
    inviteIgnore: "If you were not expecting this, you can ignore the email.",
    signupSubject: "We received your TikEventz registration",
    signupBody: (org: string) => `Thank you${org ? `, ${org}` : ""}. Your account is waiting for our team to activate it. We will email you as soon as it is active.`,
    rejectedSubject: (id: string) => `Payment ${id} not confirmed`,
    rejectedBody: (id: string) => `Payment ${id} could not be confirmed. No ticket was issued. Contact us if you paid.`,
    reversedSubject: (title: string) => `Tickets cancelled: ${title}`,
    reversedBody: (id: string, title: string) => `Payment ${id} for ${title} has been reversed. The tickets below are no longer valid and will not be accepted at the gate.`,
    reversedAsk: "Questions? Contact us.",
    cancelledSubject: (title: string, n: number) => `${n === 1 ? "Ticket" : "Tickets"} cancelled: ${title}`,
    cancelledBody: (title: string, n: number) => n === 1
      ? `The organiser has cancelled a ticket for ${title}. The ticket below is no longer valid and will not be accepted at the gate.`
      : `The organiser has cancelled tickets for ${title}. The tickets below are no longer valid and will not be accepted at the gate.`,
    cancelledAsk: "Questions? Contact the organiser.",
    newSubject: (who: string) => `New organiser waiting: ${who}`,
    newBody: "A new organiser has signed up and is waiting to be activated.",
    newButton: "Review accounts",
    newHere: "Activate it here:",
    organisation: "Organisation",
    name: "Name",
    email: "Email",
    phone: "Phone",
    colon: ":",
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
  ticket: any;
  event: { title?: string; date?: any; location?: string } | null;
  name?: string | null;
  language: EmailLanguage;
  /** Where the buyer opens the ticket: `${web}/tickets/CODE?showOnly=1`. */
  link: string;
}

/** The email of one ticket: the event, then the ticket with its QR code and link. */
export function ticketEmail({ ticket, event, name, language: lang, link }: TicketEmailInput): Built {
  const t = COPY[lang];
  const title = event?.title || "TikEventz";
  const when = event?.date ? formatDateTime(event.date, lang === "fr" ? "fr-FR" : "en-GB") : "";
  const where = [when, event?.location].filter(Boolean).join(" · ");
  const ref = ticketRef(ticket);
  const png = typeof ticket.qrCode === "string" && /^data:image\/png;base64,/.test(ticket.qrCode) ? ticket.qrCode.slice("data:image/png;base64,".length) : null;
  const attachments: NonNullable<Built["attachments"]> = png ? [{ filename: `ticket-${ref}.png`, contentType: "image/png", cid: "qr", content: Buffer.from(png, "base64") }] : [];

  const body = `
    <h1 style="margin:0 0 6px;font-size:22px;line-height:1.25">${escape(title)}</h1>
    ${where ? p(escape(where), `color:${SOFT};margin-bottom:18px`) : ""}
    ${p(`${escape(t.hello(name || undefined))} ${escape(t.ticketFor)}`)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e6dcee;border-radius:12px;margin:0 0 14px"><tr><td style="padding:16px">
      <div style="font-size:12px;letter-spacing:.05em;text-transform:uppercase;color:${SOFT}">${escape(ticket.ticketPackage?.title || "")}</div>
      <div style="font-family:'Courier New',monospace;font-size:26px;font-weight:700;letter-spacing:.06em;margin:4px 0 12px">${escape(ref)}</div>
      ${png ? `<img src="cid:qr" width="180" height="180" alt="QR ${escape(ref)}" style="display:block;width:180px;height:180px;background:#ffffff;border-radius:8px;margin:0 0 14px">` : ""}
      ${button(t.open, link)}
    </td></tr></table>
    ${p(escape(t.gate), "font-weight:600;margin-top:18px")}`;

  const text = [
    title,
    where,
    "",
    `${t.hello(name || undefined)} ${t.ticketFor}`,
    "",
    `${ticket.ticketPackage?.title ? `${ticket.ticketPackage.title} - ` : ""}${ref}`,
    link,
    "",
    t.gate,
    t.once,
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n");

  return {
    subject: t.ticketSubject(ref, title),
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

/** For a new platform user: the link where they choose their own password. */
export function inviteEmail(lang: EmailLanguage, link: string): Built {
  const t = COPY[lang];
  return {
    subject: t.inviteSubject,
    text: `${t.inviteBody}\n${link}\n\n${t.inviteIgnore}`,
    html: shell(lang, { preheader: t.inviteBody, body: `${p(escape(t.inviteBody))}${p(button(t.inviteButton, link))}`, footer: [t.inviteIgnore] }),
  };
}

/** Tells someone an administrator gave them a new password. The password is never in it. */
export function passwordChangedEmail(lang: EmailLanguage, link: string): Built {
  const t = COPY[lang];
  return {
    subject: t.changedSubject,
    text: `${t.changedBody}\n${link}\n\n${t.changedIgnore}`,
    html: shell(lang, { preheader: t.changedBody, body: `${p(escape(t.changedBody))}${p(button(t.activeButton, link))}`, footer: [t.changedIgnore] }),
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
export function newSignupEmail(a: { organisation?: string; name: string; email: string; phone?: string }, link: string, lang: EmailLanguage = "en"): Built {
  const t = COPY[lang];
  const rows = [[t.organisation, a.organisation], [t.name, a.name], [t.email, a.email], [t.phone, a.phone]].filter(([, v]) => v) as [string, string][];
  const subject = t.newSubject(a.organisation || a.name);
  return {
    subject,
    text: `${subject}\n${rows.map(([k, v]) => `${k}${t.colon} ${v}`).join("\n")}\n${t.newHere} ${link}`,
    html: shell(lang, {
      preheader: subject,
      body: `${p(escape(t.newBody))}${rows.map(([k, v]) => p(`<span style="color:${SOFT}">${escape(k)}</span><br><strong>${escape(v)}</strong>`, "margin-bottom:10px")).join("")}${p(button(t.newButton, link), "margin-top:18px")}`,
    }),
  };
}

export function paymentRejectedEmail(lang: EmailLanguage, transactionId: string): Built {
  const t = COPY[lang];
  const body = t.rejectedBody(transactionId);
  return { subject: t.rejectedSubject(transactionId), text: body, html: shell(lang, { preheader: body, body: p(escape(body)) }) };
}


export function ticketsCancelledEmail(lang: EmailLanguage, o: { eventTitle?: string; refs: string[] }): Built {
  const t = COPY[lang];
  const title = o.eventTitle || "TikEventz";
  const body = t.cancelledBody(title, o.refs.length);
  return {
    subject: t.cancelledSubject(title, o.refs.length),
    text: `${body}\n\n${o.refs.join("\n")}\n\n${t.cancelledAsk}`,
    html: shell(lang, { preheader: body, body: `${p(escape(body))}${p(o.refs.map(escape).join("<br>"), "font-family:'Courier New',monospace;font-weight:700;text-decoration:line-through")}${p(escape(t.cancelledAsk))}` }),
  };
}

export function paymentReversedEmail(lang: EmailLanguage, o: { eventTitle?: string; refs: string[]; transactionId: string }): Built {
  const t = COPY[lang];
  const title = o.eventTitle || "TikEventz";
  const body = t.reversedBody(o.transactionId, title);
  return {
    subject: t.reversedSubject(title),
    text: `${body}\n\n${o.refs.join("\n")}\n\n${t.reversedAsk}`,
    html: shell(lang, { preheader: body, body: `${p(escape(body))}${p(o.refs.map(escape).join("<br>"), "font-family:'Courier New',monospace;font-weight:700;text-decoration:line-through")}${p(escape(t.reversedAsk))}` }),
  };
}
