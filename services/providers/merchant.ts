import { PaymentProvider, StatusResult } from "./types";
import { msg } from "../i18n";

const DEFAULT_STEPS = [
  "Send {amount} to the TikMoney merchant code {code}.",
  "Keep the confirmation message: it shows the transaction ID.",
  "Enter your phone number and that transaction ID below.",
];

/** TIKMONEY_MERCHANT_STEPS replaces the steps shown to buyers; separate them with "|". */
function steps() {
  const own = (process.env.TIKMONEY_MERCHANT_STEPS || "").split("|").map((s) => s.trim()).filter(Boolean);
  return own.length ? own : DEFAULT_STEPS;
}

/**
 * Payment to a TikMoney merchant code (the merchants an admin keeps; offered while there is one). Nothing tells this server that money arrived: the buyer gives
 * the transaction ID, and an agent confirms it against the merchant records (services/merchant).
 * So a payment stays pending until someone has decided.
 */
export function merchantProvider(): PaymentProvider {
  return {
    id: "merchant",
    label: msg("TikMoney Merchant code"),
    note: "for all telecoms",
    instructions: { steps: steps() },
    currencies: ["BIF"],
    phone: { countryCode: "257", pattern: "^[67]\\d{7}$", hint: msg("8 digits starting with 6 or 7") },
    start: async () => ({ outcome: "pending", raw: {} }),
    async status(payment): Promise<StatusResult> {
      if (payment.status === "FAILED" || payment.status === "EXPIRED") {
        return { outcome: "failed", reason: payment.rejectionReason, raw: {} };
      }
      // Approved, but issuing was interrupted: finish it.
      if (payment.decision === "approve") {
        return { outcome: "successful", providerRef: payment.transactionId, amount: payment.receivedAmount, currency: payment.currency, payerPhone: payment.phone, raw: {} };
      }
      return { outcome: "pending", raw: {} };
    },
  };
}
