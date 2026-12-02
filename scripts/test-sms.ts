/**
 * Sends one test SMS through the same route the app uses, and says what happened.
 *
 *   npm run sms:test -- 79111111
 *   npm run sms:test -- +25779111111 "Your own text"
 *
 * Reads the SMS_* keys from .env like the server does. Never prints the API key.
 */
import "dotenv/config";
import { routeFor, smsRoutes } from "../services/sms";

const DEFAULT_TEXT = "TikEventz test SMS. If you can read this, SMS sending works.";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** 8-digit local Burundi mobile numbers get 257 in front; anything else must be 10 to 15 digits with its country code. */
function normalise(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (/^[67]\d{7}$/.test(digits)) return `257${digits}`;
  if (digits.length < 10 || digits.length > 15) fail(`"${raw}" is not a phone number. Use 8 digits (79111111) or the full number (+25779111111).`);
  return digits;
}

async function main() {
  const [rawTo, ...rest] = process.argv.slice(2);
  if (!rawTo) fail("Usage: npm run sms:test -- <phone number> [message]");
  const to = normalise(rawTo);
  const text = rest.join(" ").trim() || DEFAULT_TEXT;

  const routes = smsRoutes();
  const route = routeFor(to);
  console.log(`Routes configured: ${routes.map((r) => r.countryCode).join(", ") || "none"}`);
  if (!route) fail(`No SMS route for ${to}. Add its country code to SMS_ROUTES.`);

  const prefix = route.countryCode === "257" && !process.env.SMS_ROUTES ? "SMS_" : `SMS_${route.countryCode}_`;
  const user = process.env[prefix === "SMS_" ? "SMS_API_USERNAME" : `${prefix}USERNAME`];
  const provider = (process.env[`${prefix}PROVIDER`] || "africastalking").toLowerCase();
  console.log(`Route ${route.countryCode}: provider ${provider}, username ${user || "(not set)"}, sender ${route.senderId || "Africa's Talking default (none set)"}`);
  if (provider === "africastalking" && user === "sandbox") console.log("Sandbox account: the message shows in the Africa's Talking simulator, not on a real phone.");
  console.log(`Sending to ${to}: ${text}\n`);

  // The route's send() reports through the console and never throws, so read what it prints.
  const lines: string[] = [];
  const { log, error } = console;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); log(...args); };
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); error(...args); };
  try {
    await route.send(to, text, "TIKEVENTZ");
  } finally {
    console.log = log;
    console.error = error;
  }

  const logged = lines.find((l) => l.startsWith("SMS[log]"));
  if (logged) return log("\nResult: printed only (log provider). Nothing was sent.");

  const sent = lines.find((l) => l.startsWith("SMS sent "));
  if (!sent) return fail("\nResult: NOT SENT. See the error above.");

  try {
    const recipient = JSON.parse(sent.slice("SMS sent ".length))?.SMSMessageData?.Recipients?.[0];
    if (!recipient) {
      const why = JSON.parse(sent.slice("SMS sent ".length))?.SMSMessageData?.Message;
      const hint = why === "InvalidSenderId" ? " Leave the route's SENDER_ID empty, or use one Africa's Talking has approved for this country." : "";
      return fail(`\nResult: REJECTED by Africa's Talking: ${why || "no reason given"}.${hint}`);
    }
    const ok = recipient.status === "Success" || recipient.statusCode === 101;
    console.log(`\nResult: ${ok ? "ACCEPTED" : "REJECTED"} by Africa's Talking. Status: ${recipient.status} (${recipient.statusCode}), cost: ${recipient.cost ?? "n/a"}`);
    if (!ok) process.exit(1);
  } catch {
    console.log("\nResult: sent, but the answer could not be read.");
  }
}

main().catch((err) => fail(`Failed: ${err?.message || err}`));
