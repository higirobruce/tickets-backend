import "dotenv/config";
import mongoose from "mongoose";
import app from "./app";
import { jwtSecret } from "./middleware/auth";
import { enabledProviderIds, enabledProviders } from "./services/providers/registry";
import { ProviderConfigError } from "./services/providers/types";
import { smsRoutes } from "./services/sms/routes";
import { fillMissingSlugs } from "./services/slugs";
import { assignExistingStaff } from "./services/team";
import { adoptConfiguredMerchant } from "./services/merchantProfiles";
import { eventModel } from "./models/events";
import { purgeOldBadgePhotos } from "./services/badgePhotos";
import { emailConfigured, startOutbox } from "./services/outbox";

const PORT = process.env.PORT || 8081;

const mongoDB =
  (process.env.TICKETS_DB as string) || "mongodb://localhost:27017/tickets";

jwtSecret(); // fail fast in production when it is missing
// enabledProviderIds covers both PAYMENTS_MODE=mock and PAYMENT_PROVIDERS containing mock.
try {
  if (enabledProviderIds().includes("mock")) {
    console.warn("The mock payment provider is enabled: every purchase with it is treated as paid. Testing only.");
  }
} catch {
  // A bad PAYMENT_PROVIDERS is reported by the config check below.
}

// Fail fast on a bad payment/SMS config instead of at the first purchase. Tests build providers per file.
if (!process.env.VITEST) {
  try {
    enabledProviders();
    smsRoutes();
  } catch (err) {
    if (err instanceof ProviderConfigError) {
      console.error(`Configuration error: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

mongoose.connect(mongoDB);
const db = mongoose.connection;
db.on("error", console.error.bind(console, "MongoDB connection error:"));
db.once("open", async () => {
  console.log("connected to db");
  try {
    const filled = await fillMissingSlugs(eventModel);
    if (filled) console.log(`Gave ${filled} event(s) a web address (slug)`);
  } catch (err) {
    console.error("Could not give events their slugs:", err);
  }
  try {
    const assigned = await assignExistingStaff();
    if (assigned) console.log(`Assigned ${assigned} gate account(s) to their current events`);
  } catch (err) {
    console.error("Could not assign gate accounts to events:", err);
  }
  try {
    if (await adoptConfiguredMerchant()) console.log("Made a merchant from TIKMONEY_MERCHANT_CODE; name it on the Merchants page");
  } catch (err) {
    console.error("Could not make a merchant from TIKMONEY_MERCHANT_CODE:", err);
  }
});

// Staff photos are kept for a while after their event, then deleted. Checked at start and every day.
const purgePhotos = () => purgeOldBadgePhotos().then((n) => n && console.log(`Deleted ${n} staff photo(s) of ended events`)).catch((err) => console.error("Could not delete old staff photos:", err));
db.once("open", () => {
  purgePhotos();
  setInterval(purgePhotos, 24 * 60 * 60 * 1000).unref();
});

// Emails wait in the outbox and go out in the background, with retries. Not started under tests.
if (!process.env.VITEST) {
  db.once("open", () => {
    if (emailConfigured()) startOutbox();
    else console.log("Email is not set up (SMTP_HOST and EMAIL_FROM), so no email will be sent.");
  });
}

app.listen(PORT, () => {
  console.log(`⚡️[server]: Server is running at ${PORT}`);
});
