import { africasTalking } from "./africastalking";
import { pindo } from "./pindo";
import { smsGate } from "./smsgate";
import { smsTo } from "./smsto";
import { send as logSend } from "./log";
import type { SendResult } from "./result";
import { reportsConfigured } from "../smsReports";

export type Language = "rw" | "fr" | "rn" | "en";

export interface SmsRoute {
  countryCode: string;
  language: Language;
  senderId?: string;
  /** `from` is the caller's sender, used only when the route has no senderId. */
  send(to: string, text: string, from?: string): Promise<SendResult | void>;
}

const LANGUAGES: Language[] = ["rw", "fr", "rn", "en"];
const DEFAULT_LANGUAGE: Record<string, Language> = { "250": "rw", "257": "fr" };

let cached: SmsRoute[] | null = null;

function parseLanguage(countryCode: string, value?: string): Language {
  if (!value) return DEFAULT_LANGUAGE[countryCode] ?? "en";
  const lang = value.trim().toLowerCase() as Language;
  return LANGUAGES.includes(lang) ? lang : "en";
}

/** One Africa's Talking account for Burundi, configured by the unprefixed SMS_* keys. */
function legacyRoute(): SmsRoute {
  const env = process.env;
  return {
    countryCode: "257",
    language: "fr",
    senderId: env.SMS_SENDER_ID || undefined,
    send: africasTalking({
      username: env.SMS_API_USERNAME,
      apiKey: env.SMS_API_KEY,
      senderId: env.SMS_SENDER_ID || undefined,
      fallbackNumber: env.SMS_FALLBACK_NUMBER || undefined,
      credentialEnv: "SMS_API_KEY and SMS_API_USERNAME",
    }),
  };
}

/**
 * Where a provider that takes the address with each message should report. None until reports are set up
 * and the API has a public https address.
 */
function reportUrl() {
  const base = (process.env.TICKETS_BCKEND_URL || "").replace(/\/+$/, "");
  const token = process.env.SMS_REPORT_TOKEN || "";
  return reportsConfigured() && base.startsWith("https://") ? `${base}/sms/reports/${encodeURIComponent(token)}#json` : undefined;
}

function countryRoute(countryCode: string): SmsRoute {
  const env = process.env;
  const key = (name: string) => env[`SMS_${countryCode}_${name}`] || undefined;
  const senderId = key("SENDER_ID");
  const provider = (key("PROVIDER") || "africastalking").toLowerCase();
  // Pindo, SMS.to and SMSGate have keys of their own, so switching provider and back loses nobody's settings.
  const send = provider === "log"
    ? logSend
    : provider === "pindo"
    ? pindo({ token: key("PINDO_TOKEN"), sender: key("PINDO_SENDER"), credentialEnv: `SMS_${countryCode}_PINDO_TOKEN` })
    : provider === "smsto"
    ? smsTo({ apiKey: key("SMSTO_API_KEY"), sender: key("SMSTO_SENDER"), reportUrl: reportUrl(), credentialEnv: `SMS_${countryCode}_SMSTO_API_KEY` })
    : provider === "smsgate"
    ? smsGate({ username: key("SMSGATE_USERNAME"), password: key("SMSGATE_PASSWORD"), credentialEnv: `SMS_${countryCode}_SMSGATE_USERNAME and SMS_${countryCode}_SMSGATE_PASSWORD` })
    : africasTalking({
      username: key("USERNAME"),
      apiKey: key("API_KEY"),
      senderId,
      fallbackNumber: key("FALLBACK_NUMBER"),
      credentialEnv: `SMS_${countryCode}_USERNAME and SMS_${countryCode}_API_KEY`,
    });
  // The route's sender name is the one of the provider in use; a phone has none.
  const shown = provider === "pindo" ? key("PINDO_SENDER") : provider === "smsto" ? key("SMSTO_SENDER") : provider === "smsgate" ? undefined : senderId;
  return { countryCode, language: parseLanguage(countryCode, key("LANG")), senderId: shown, send };
}

/** Routes from env, built once; `SMS_ROUTES` unset means the single route for Burundi, on the SMS_* keys. */
export function smsRoutes(): SmsRoute[] {
  if (cached) return cached;
  const codes = (process.env.SMS_ROUTES || "")
    .split(",")
    .map((c) => c.replace(/\D/g, ""))
    .filter(Boolean);
  cached = codes.length ? codes.map(countryRoute) : [legacyRoute()];
  return cached;
}

/**
 * The country codes phone forms offer: Burundi always, and first, so it is what a form starts on, then the
 * other countries with a route. A server set up for another country only must not make that one the default.
 */
export function phoneCountries(): string[] {
  return ["257", ...smsRoutes().map((r) => r.countryCode).filter((code) => code !== "257")];
}

/** Forgets the cached routes so the next call re-reads env (tests). */
export function resetSmsRoutes() {
  cached = null;
}

/** Longest country code that prefixes the number's digits wins. */
export function routeFor(to: string): SmsRoute | undefined {
  const digits = String(to).replace(/\D/g, "");
  let best: SmsRoute | undefined;
  for (const route of smsRoutes()) {
    if (digits.startsWith(route.countryCode) && route.countryCode.length > (best?.countryCode.length ?? 0)) {
      best = route;
    }
  }
  return best;
}

export function languageFor(to: string): Language {
  return routeFor(to)?.language ?? "fr";
}
