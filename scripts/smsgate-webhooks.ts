/**
 * Tells SMSGate where to report what became of each SMS, so the ticket dialog can say "Delivered" or why not.
 * Run once after setting the SMSGATE login and SMS_REPORT_TOKEN, and again whenever either changes.
 *
 *   npm run sms:gateway-reports
 *
 * Never prints the password or the token.
 */
import "dotenv/config";
import { SMSGATE_API, smsGateAuth } from "../services/sms/smsgate";
import { reportsConfigured } from "../services/smsReports";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main() {
  const code = (process.env.SMS_ROUTES || "")
    .split(",")
    .map((c) => c.trim())
    .find((c) => (process.env[`SMS_${c}_PROVIDER`] || "").toLowerCase() === "smsgate");
  if (!code) fail("No country uses smsgate. Set SMS_<code>_PROVIDER=smsgate first.");
  const username = process.env[`SMS_${code}_SMSGATE_USERNAME`];
  const password = process.env[`SMS_${code}_SMSGATE_PASSWORD`];
  if (!username || !password) fail(`Set SMS_${code}_SMSGATE_USERNAME and SMS_${code}_SMSGATE_PASSWORD first.`);
  const base = (process.env.TICKETS_BCKEND_URL || "").replace(/\/+$/, "");
  if (!base.startsWith("https://")) fail("TICKETS_BCKEND_URL must be the https address of the API.");
  if (!reportsConfigured()) fail("Set SMS_REPORT_TOKEN (16 characters or more) first.");

  for (const event of ["sms:sent", "sms:delivered", "sms:failed"]) {
    // A fixed id, so running this again replaces the old address instead of adding a second one.
    const res = await fetch(`${SMSGATE_API}/webhooks`, {
      method: "POST",
      headers: { Authorization: smsGateAuth(username, password), "Content-Type": "application/json" },
      body: JSON.stringify({ id: `tikeventz-${event.replace(":", "-")}`, url: `${base}/sms/reports/${process.env.SMS_REPORT_TOKEN}`, event }),
    });
    if (!res.ok) fail(`${event}: SMSGate answered ${res.status}. ${(await res.text()).slice(0, 150).replace(process.env.SMS_REPORT_TOKEN!, "…")}`);
    console.log(`${event}: registered`);
  }
  console.log(`Done. SMSGate will report to ${base}/sms/reports/…`);
}

main().catch((err) => fail(`Failed: ${err?.message || err}`));
