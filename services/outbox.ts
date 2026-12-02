import { emailModel, EmailStatuses } from "../models/emails";

export interface OutgoingEmail {
  kind: string;
  to: string;
  subject: string;
  text?: string;
  html?: string;
  attachments?: { filename: string; contentType: string; cid?: string; content: Buffer }[];
  tickets?: any[];
  resend?: boolean;
  by?: any;
  sensitive?: boolean;
}

/** Minutes to wait after each failed attempt; the last attempt that fails gives up. */
export const RETRY_MINUTES = [1, 5, 30, 120];
export const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const STALE_LOCK_MS = 2 * 60 * 1000;
const EVERY_MS = 5000;

/** Ticket emails go out only when SMTP is configured; otherwise delivery is SMS only. */
export function emailConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.EMAIL_FROM);
}

export interface Transport {
  sendMail(message: any): Promise<{ messageId?: string }>;
}
let transport: Transport | null = null;

/** The real SMTP connection, made on first use. Short timeouts, so a dead mail server fails fast. */
async function smtp(): Promise<Transport> {
  if (!transport) {
    const nodemailer = (await import("nodemailer")).default;
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT || 587),
      secure: process.env.SMTP_SECURE === "true",
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      pool: true,
      maxConnections: 3,
    }) as unknown as Transport;
  }
  return transport;
}

/** Tests plug in a recording transport; pass null to go back to SMTP. */
export function useTransport(t: Transport | null) {
  transport = t;
}

/** Puts an email in the outbox and starts sending at once. Resolves with the stored email, never waiting for the mail server. */
export async function queueEmail(message: OutgoingEmail) {
  const doc = await emailModel.create({ ...message, to: message.to.trim() });
  kick();
  return doc;
}

/** Hard failures: the server said this address cannot receive mail (5xx on the recipient), so do not try again. */
function isPermanent(err: any) {
  const code = Number(err?.responseCode);
  if (err?.code === "EENVELOPE" || (code >= 550 && code <= 559 && err?.command === "RCPT TO")) return true;
  return Array.isArray(err?.rejected) && err.rejected.length > 0 && code >= 500 && code < 560;
}

const short = (err: any) => String(err?.response || err?.message || err).replace(/\s+/g, " ").slice(0, 300);

async function sendOne(doc: any) {
  const from = process.env.EMAIL_FROM;
  try {
    const mailer = await smtp();
    const info = await mailer.sendMail({
      from,
      replyTo: process.env.EMAIL_REPLY_TO || undefined,
      to: doc.to,
      subject: doc.subject,
      text: doc.text,
      html: doc.html,
      attachments: (doc.attachments || []).map((a: any) => ({ filename: a.filename, contentType: a.contentType, cid: a.cid, content: a.content })),
    });
    const done: any = { status: EmailStatuses.sent, sentAt: new Date(), providerId: info?.messageId, lastError: null, permanent: false };
    const update: any = { $set: done, $unset: { lockedAt: "" } };
    if (doc.sensitive) update.$unset = { ...update.$unset, text: "", html: "", attachments: "" };
    await emailModel.updateOne({ _id: doc._id }, update);
  } catch (err: any) {
    const permanent = isPermanent(err);
    const giveUp = permanent || doc.attempts >= MAX_ATTEMPTS;
    const set: any = {
      lastError: short(err),
      permanent,
      status: giveUp ? EmailStatuses.failed : EmailStatuses.queued,
      nextAttemptAt: new Date(Date.now() + (RETRY_MINUTES[doc.attempts - 1] ?? 120) * 60_000),
    };
    const update: any = { $set: set, $unset: { lockedAt: "" } };
    if (giveUp && doc.sensitive) update.$unset = { ...update.$unset, text: "", html: "", attachments: "" };
    await emailModel.updateOne({ _id: doc._id }, update);
    console.error(`Email "${doc.subject}" to ${doc.to} ${giveUp ? "given up" : `will retry (attempt ${doc.attempts} of ${MAX_ATTEMPTS})`}: ${set.lastError}`);
  }
}

/** Sends what is due, oldest first. Several runs never overlap, and a crashed run's emails are picked up again. */
let running: Promise<void> | null = null;
export function processOutbox(): Promise<void> {
  if (running) return running;
  running = (async () => {
    if (!emailConfigured() && !transport) return;
    for (;;) {
      const now = new Date();
      const doc = await emailModel.findOneAndUpdate(
        {
          $or: [
            { status: EmailStatuses.queued, nextAttemptAt: { $lte: now } },
            { status: EmailStatuses.sending, lockedAt: { $lt: new Date(now.getTime() - STALE_LOCK_MS) } },
          ],
        },
        { $set: { status: EmailStatuses.sending, lockedAt: now }, $inc: { attempts: 1 } },
        { sort: { nextAttemptAt: 1 }, new: true }
      );
      if (!doc) return;
      await sendOne(doc);
    }
  })()
    .catch((err) => console.error("Email outbox run failed:", err))
    .finally(() => { running = null; });
  return running;
}

/** Starts a run without waiting for it. */
export function kick() {
  setImmediate(() => { void processOutbox(); });
}

/** Sends everything that is due and waits for it (tests, and the email:test command). */
export async function drainOutbox() {
  for (let i = 0; i < 50; i++) {
    await processOutbox();
    if (!(await emailModel.exists({ status: EmailStatuses.queued, nextAttemptAt: { $lte: new Date() } }))) return;
  }
}

/** Runs the outbox in the background every few seconds, which also retries what failed. */
export function startOutbox() {
  setInterval(() => { void processOutbox(); }, EVERY_MS).unref();
  void processOutbox();
}
