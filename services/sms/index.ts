import { routeFor } from "./routes";
import { recordSend } from "../smsReports";

export { smsRoutes, routeFor, languageFor, resetSmsRoutes } from "./routes";
export type { Language, SmsRoute } from "./routes";

/**
 * Fire-and-forget: picks the route for the number's country code and never
 * throws, so an SMS problem can never fail a purchase.
 */
export default function sendMessage(to: string, message: string, from?: string, context: { ticket?: unknown } = {}): void {
  const route = routeFor(to);
  if (!route) {
    console.warn(`SMS to ${to} unrouted: no route for its country code`);
    return;
  }
  route.send(to, message, from)
    // Kept so the delivery report that follows can be matched to it.
    .then((result) => (result ? recordSend(to, result, context.ticket).catch((err) => console.error(`SMS to ${to}: could not record it:`, err)) : undefined))
    .catch((err) => console.error(`SMS to ${to} failed:`, err));
}
