/**
 * Checks that email works from this server, step by step, and says what to fix.
 *
 *   npm run email:test -- you@example.com
 *
 * Reads the SMTP_* and EMAIL_FROM keys from .env like the server does. Never prints the password.
 */
import "dotenv/config";
import dns from "dns/promises";
import nodemailer from "nodemailer";
import { validEmail } from "../services/email";

const ok = (m: string) => console.log(`  OK    ${m}`);
const bad = (m: string) => console.log(`  FAIL  ${m}`);
const note = (m: string) => console.log(`  note  ${m}`);

function explain(err: any): string {
  const code = String(err?.code || "");
  const response = String(err?.response || err?.message || err);
  if (code === "EAUTH" || /535|authentication/i.test(response)) return "The mail server refused the username or password. Check SMTP_USER and SMTP_PASS (for Resend the user is `resend` and the password is the API key).";
  if (["ETIMEDOUT", "ECONNREFUSED", "ESOCKET", "ECONNECTION", "ENOTFOUND", "EDNS"].includes(code)) return `Cannot reach ${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587}. Check SMTP_HOST, then try port 465 with SMTP_SECURE=true or 2587/2525. Some hosts block outgoing mail ports.`;
  if (/sender|from address|not verified|domain.*verif|not allowed|550|553/i.test(response)) return "The mail server does not accept the From address. Verify the domain of EMAIL_FROM with your provider (its DNS records) and use an address on it.";
  if (code === "ESTREAM" || /tls|ssl/i.test(response)) return "A TLS problem. Port 465 needs SMTP_SECURE=true; ports 587 and 2587 need SMTP_SECURE=false.";
  return response;
}

async function records(domain: string) {
  const txt = async (name: string) => (await dns.resolveTxt(name).catch(() => [])).map((parts) => parts.join(""));
  const spf = (await txt(domain)).filter((r) => r.toLowerCase().startsWith("v=spf1"));
  if (spf.length === 0) bad(`SPF: no record on ${domain}. Receivers may distrust mail from it. Add the SPF record your provider shows.`);
  else if (spf.length > 1) bad(`SPF: ${spf.length} SPF records on ${domain}. There must be only one, so merge them into a single record.`);
  else ok(`SPF found: ${spf[0].slice(0, 90)}`);
  const dmarc = (await txt(`_dmarc.${domain}`)).filter((r) => r.toLowerCase().startsWith("v=dmarc1"));
  if (dmarc.length === 0) bad(`DMARC: no record on _dmarc.${domain}. Add a TXT record "v=DMARC1; p=none" to begin with.`);
  else ok(`DMARC found: ${dmarc[0].slice(0, 90)}`);
  note("DKIM cannot be checked from here (its name depends on the provider). Your provider's dashboard shows whether the domain is verified.");
}

async function main() {
  const to = validEmail(process.argv[2]);
  if (!to) { console.error("Usage: npm run email:test -- <your email address>"); process.exit(1); }
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, EMAIL_FROM, EMAIL_REPLY_TO } = process.env;

  console.log("1. Settings");
  if (!SMTP_HOST) bad("SMTP_HOST is not set, so the app sends no email at all.");
  else ok(`SMTP_HOST ${SMTP_HOST}, port ${SMTP_PORT || 587}, ${SMTP_SECURE === "true" ? "secure (TLS from the start)" : "STARTTLS"}, user ${SMTP_USER || "(none)"}${SMTP_USER && !SMTP_PASS ? " but SMTP_PASS is empty" : ""}`);
  if (!EMAIL_FROM) bad('EMAIL_FROM is not set (for example: "TikEventz <tickets@tikeventz.com>").');
  else ok(`EMAIL_FROM ${EMAIL_FROM}`);
  note(EMAIL_REPLY_TO ? `Replies go to ${EMAIL_REPLY_TO}.` : "EMAIL_REPLY_TO is not set, so a buyer who replies writes to the From address. Set it to a mailbox someone reads.");
  if (!SMTP_HOST || !EMAIL_FROM) process.exit(1);

  console.log("\n2. Sender's domain");
  const domain = EMAIL_FROM.match(/@([^>\s]+)>?\s*$/)?.[1];
  if (domain) await records(domain).catch((err) => note(`DNS lookup failed: ${err.message}`));
  else bad("Could not read the domain from EMAIL_FROM.");

  console.log("\n3. Connection");
  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT || 587),
    secure: SMTP_SECURE === "true",
    auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000,
  });
  try { await transporter.verify(); ok("Connected and logged in."); } catch (err) { bad(explain(err)); process.exit(1); }

  console.log(`\n4. Sending a test email to ${to}`);
  try {
    const info = await transporter.sendMail({
      from: EMAIL_FROM, replyTo: EMAIL_REPLY_TO || undefined, to,
      subject: "TikEventz email test",
      text: "If you can read this, the TikEventz server can send email.",
      html: '<p style="font-family:Helvetica,Arial,sans-serif">If you can read this, the TikEventz server can send email.</p>',
    });
    ok(`Accepted by the mail server (${info.messageId}).`);
    note("Accepted is not delivered: check the inbox, and the spam folder, in a minute. In Gmail, 'Show original' shows SPF, DKIM and DMARC as PASS or FAIL.");
  } catch (err) { bad(explain(err)); process.exit(1); }
}

main().catch((err) => { console.error("Failed:", err?.message || err); process.exit(1); });
