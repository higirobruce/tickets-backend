import { routeFor } from "./routes";
import { recordSend } from "../smsReports";
import type { SendResult } from "./result";

export { smsRoutes, phoneCountries, hasRoute, routeFor, languageFor, resetSmsRoutes } from "./routes";
export type { Language, SmsRoute } from "./routes";

/**
 * Picks the route for the number's country code and never throws, so an SMS
 * problem can never fail a purchase. Most callers do not wait; one that does
 * gets what the provider said (nothing when there is no route).
 */
export default async function sendMessage(to: string, message: string, from?: string, context: { ticket?: unknown } = {}): Promise<SendResult | undefined> {
  const route = routeFor(to);
  if (!route) {
    console.warn(`SMS to ${to} unrouted: no route for its country code`);
    return;
  }
  try {
    const result = (await route.send(to, message, from)) || undefined;
    // Kept so the delivery report that follows can be matched to it.
    if (result) await recordSend(to, result, context.ticket).catch((err) => console.error(`SMS to ${to}: could not record it:`, err));
    return result;
  } catch (err: any) {
    console.error(`SMS to ${to} failed: ${err?.message || err}`);
    return { accepted: false, reason: "The SMS could not be sent" };
  }
}
