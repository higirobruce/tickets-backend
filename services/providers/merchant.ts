import { PaymentProvider, ProviderConfigError, StatusResult } from "./types";

const DEFAULT_STEPS = [
  "Send {amount} to TikMoney merchant code {code}.",
  "Keep the confirmation message: it shows the transaction ID.",
  "Enter your phone number and that transaction ID below.",
];

/** TIKMONEY_MERCHANT_STEPS replaces the steps shown to buyers; separate them with "|". */
function steps() {
  const own = (process.env.TIKMONEY_MERCHANT_STEPS || "").split("|").map((s) => s.trim()).filter(Boolean);
  return own.length ? own : DEFAULT_STEPS;
}

/**
 * Payment to the TikMoney merchant code. Nothing tells this server that money arrived: the buyer gives
 * the transaction ID, and an agent confirms it against the merchant records (services/merchant).
 * So a payment stays pending until someone has decided.
 */
export function merchantProvider(): PaymentProvider {
  const code = process.env.TIKMONEY_MERCHANT_CODE?.trim();
  if (!code) throw new ProviderConfigError("The merchant code needs TIKMONEY_MERCHANT_CODE");
  return {
    id: "merchant",
    label: "TikMoney Merchant code",
    note: "for all telecoms",
    instructions: { code, steps: steps() },
    currencies: ["BIF"],
    phone: { countryCode: "257", pattern: "^[67]\\d{7}$", hint: "8 digits starting with 6 or 7" },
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
