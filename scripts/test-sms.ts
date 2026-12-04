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
import { PINDO_TEST_SENDER } from "../services/sms/pindo";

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
  const name = provider === "pindo" ? "Pindo" : provider === "smsto" ? "SMS.to" : provider === "smsgate" ? "SMSGate" : "Africa's Talking";
  console.log(
    provider === "smsgate"
      ? `Route ${route.countryCode}: provider smsgate, login ${process.env[`${prefix}SMSGATE_USERNAME`] && process.env[`${prefix}SMSGATE_PASSWORD`] ? "set" : "(not set)"}, sent from the phone's own number`
      : provider === "pindo"
      ? `Route ${route.countryCode}: provider pindo, token ${process.env[`${prefix}PINDO_TOKEN`] ? "set" : "(not set)"}, sender ${route.senderId || `${PINDO_TEST_SENDER} (none set)`}`
      : provider === "smsto"
      ? `Route ${route.countryCode}: provider smsto, API key ${process.env[`${prefix}SMSTO_API_KEY`] ? "set" : "(not set)"}, sender ${route.senderId || "SMS.to's own (none set)"}`
      : `Route ${route.countryCode}: provider ${provider}, username ${user || "(not set)"}, sender ${route.senderId || "Africa's Talking default (none set)"}`
  );
  if (provider === "africastalking" && user === "sandbox") console.log("Sandbox account: the message shows in the Africa's Talking simulator, not on a real phone.");
  console.log(`Sending to ${to}: ${text}\n`);

  const result = await route.send(to, text, "TIKEVENTZ");
  if (provider === "log") return console.log("\nResult: printed only (log provider). Nothing was sent.");
  if (!result?.accepted) {
    const hint = result?.reason === "InvalidSenderId" ? " Leave the route's SENDER_ID empty, or use one Africa's Talking has approved for this country." : "";
    return fail(`\nResult: NOT SENT. ${result?.reason || "See the error above"}.${hint}`);
  }
  console.log(`\nResult: ACCEPTED by ${name}. The line above shows its answer. Accepted is not yet delivered: check that it arrives.`);
}

main().catch((err) => fail(`Failed: ${err?.message || err}`));
