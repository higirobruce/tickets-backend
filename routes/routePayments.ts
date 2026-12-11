import { Router, Request, Response, NextFunction } from "express";
import { paymentModel } from "../models/payments";
import { eventModel } from "../models/events";
import { isObjectId } from "../services/slugs";
import { enabledProviders, getProvider } from "../services/providers/registry";
import { ProviderError } from "../services/providers/types";
import { phoneCountries } from "../services/sms/routes";
import { callProvider, checkPayment, startPayment } from "../services/payments";
import { merchantList } from "../services/merchantProfiles";
import { ONLINE_OFF, onlinePayments } from "../services/selling";
import { failureText, msg, tr } from "../services/i18n";

const router = Router();

/**
 * Closes the doors a buyer pays through while online payment is off. Payments already under way are
 * still followed to their end, and agents record theirs on their own desk.
 */
function whileOnline(req: Request, res: Response, next: NextFunction) {
  if (onlinePayments()) return next();
  res.status(403).send({ errorMessage: tr(ONLINE_OFF) });
}

/** A provider fault is 502 with its message; anything else is ours and goes to the app's 500 handler. */
export function fail(res: Response, next: NextFunction, err: unknown) {
  if (err instanceof ProviderError) {
    return res.status(502).send({ errorMessage: failureText(err, msg("The payment provider could not be reached. Try again"), err.message) });
  }
  next(err);
}

/** Only what the checkout needs; never configuration. */
router.get("/providers", async (req, res, next) => {
  try {
    if (!onlinePayments()) return res.send([]);
    // The codes of the organiser whose event it is, and the platform's. Without an event, only the platform's.
    const named = String(req.query.event ?? "");
    const event: any = isObjectId(named) ? await eventModel.findById(named).select("owner") : null;
    const merchants = await merchantList(event?.owner);
    // Merchant codes are offered while there is a merchant, whatever else is switched on.
    const offered = enabledProviders().filter((p) => p.id !== "merchant");
    if (merchants.length) offered.push(getProvider("merchant")!);
    res.send(offered.map(({ id, label, currencies, phone, note, instructions }) => ({
      id, label, currencies, phone, note, instructions,
      ...(id === "merchant" ? { merchants } : {}),
    })));
  } catch (err) {
    next(err);
  }
});

/** Country codes for the forms that take a phone number, Burundi first. */
router.get("/countries", (req, res) => {
  res.send({ countries: phoneCountries() });
});

router.post("/start", whileOnline, async (req, res, next) => {
  const { provider, eventId, packageId, quantity, phone, ticketPhone, ticketCountry, buyer, transactionId, merchantId } = req.body || {};
  try {
    const result = await startPayment({ provider, eventId, packageId, quantity, phone, ticketPhone, ticketCountry, buyer, transactionId, merchantId });
    res.status(result.code).send(result.body);
  } catch (err) {
    fail(res, next, err);
  }
});

router.post("/lookup", whileOnline, async (req, res, next) => {
  const { provider: id, phone } = req.body || {};
  const provider = getProvider(String(id));
  if (!provider?.lookup) return res.status(400).send({ errorMessage: tr("This payment method cannot look up accounts") });
  if (provider.phone && (typeof phone !== "string" || !new RegExp(provider.phone.pattern).test(phone))) {
    return res.status(400).send({ errorMessage: tr(provider.phone.hint) });
  }
  try {
    res.send(await callProvider(() => provider.lookup!(phone)));
  } catch (err) {
    fail(res, next, err);
  }
});

/**
 * Providers call this when a payment reaches a final state. The body only names the payment;
 * its status is always re-read from the provider before anything is issued.
 */
const handleCallback = async (req: Request, res: Response, next: NextFunction) => {
  const provider = getProvider(String(req.params.provider));
  const refId = provider?.callbackRef?.(req);
  try {
    const payment = refId ? await paymentModel.findOne({ refId: String(refId), provider: provider!.id }) : null;
    if (!payment) return res.status(404).send({ errorMessage: tr("Unknown payment reference") });
    const result = await checkPayment(payment.refId);
    res.status(result.code >= 500 ? 500 : 200).send({ received: true, status: result.body?.status });
  } catch (err) {
    fail(res, next, err);
  }
};
router.post("/:provider/callback", handleCallback);
router.put("/:provider/callback", handleCallback);

router.get("/:refId", async (req, res, next) => {
  try {
    const result = await checkPayment(String(req.params.refId));
    res.status(result.code).send(result.body);
  } catch (err) {
    fail(res, next, err);
  }
});

export default router;
