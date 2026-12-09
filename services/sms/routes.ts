import { africasTalking } from "./africastalking";
import { pindo } from "./pindo";
import { smsGate } from "./smsgate";
import { smsTo } from "./smsto";
import { send as logSend } from "./log";
import type { SendResult } from "./result";
import { reportsConfigured } from "../smsReports";
import { dialCodeOf, dialCodesByName, isDialCode } from "./dialCodes";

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
let cachedDefault: SmsRoute | null | undefined;

function parseLanguage(countryCode: string, value?: string, fallback: Language = "en"): Language {
  if (!value) return DEFAULT_LANGUAGE[countryCode] ?? fallback;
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

/** `name` is what follows SMS_ in the keys: a country code, or DEFAULT for the route every other country uses. */
function countryRoute(countryCode: string, name: string = countryCode, fallbackLanguage?: Language): SmsRoute {
  const env = process.env;
  const key = (suffix: string) => env[`SMS_${name}_${suffix}`] || undefined;
  const senderId = key("SENDER_ID");
  const provider = (key("PROVIDER") || "africastalking").toLowerCase();
  // Pindo, SMS.to and SMSGate have keys of their own, so switching provider and back loses nobody's settings.
  const send = provider === "log"
    ? logSend
    : provider === "pindo"
    ? pindo({ token: key("PINDO_TOKEN"), sender: key("PINDO_SENDER"), credentialEnv: `SMS_${name}_PINDO_TOKEN` })
    : provider === "smsto"
    ? smsTo({ apiKey: key("SMSTO_API_KEY"), sender: key("SMSTO_SENDER"), reportUrl: reportUrl(), credentialEnv: `SMS_${name}_SMSTO_API_KEY` })
    : provider === "smsgate"
    ? smsGate({ username: key("SMSGATE_USERNAME"), password: key("SMSGATE_PASSWORD"), credentialEnv: `SMS_${name}_SMSGATE_USERNAME and SMS_${name}_SMSGATE_PASSWORD` })
    : africasTalking({
      username: key("USERNAME"),
      apiKey: key("API_KEY"),
      senderId,
      fallbackNumber: key("FALLBACK_NUMBER"),
      credentialEnv: `SMS_${name}_USERNAME and SMS_${name}_API_KEY`,
    });
  // The route's sender name is the one of the provider in use; a phone has none.
  const shown = provider === "pindo" ? key("PINDO_SENDER") : provider === "smsto" ? key("SMSTO_SENDER") : provider === "smsgate" ? undefined : senderId;
  return { countryCode, language: parseLanguage(countryCode, key("LANG"), fallbackLanguage), senderId: shown, send };
}

/** Routes from env, built once; `SMS_ROUTES` unset means the single route for Burundi, on the SMS_* keys. */
export function smsRoutes(): SmsRoute[] {
  if (cached) return cached;
  const codes = (process.env.SMS_ROUTES || "")
    .split(",")
    .map((c) => c.replace(/\D/g, ""))
    .filter(Boolean);
  cached = codes.length ? codes.map((code) => countryRoute(code)) : [legacyRoute()];
  return cached;
}

/**
 * The route for every country without one of its own, set up by SMS_DEFAULT_* keys (SMS_DEFAULT_PROVIDER turns it
 * on). Its messages are in French unless SMS_DEFAULT_LANG says otherwise. Only a provider that reaches the whole
 * world suits it, SMS.to for one.
 */
function defaultRoute(): SmsRoute | undefined {
  if (cachedDefault === undefined) {
    cachedDefault = process.env.SMS_DEFAULT_PROVIDER ? countryRoute("", "DEFAULT", "fr") : null;
  }
  return cachedDefault ?? undefined;
}

/**
 * The country codes phone forms offer: Burundi always, and first, so it is what a form starts on, then the
 * other countries with a route. A server set up for another country only must not make that one the default.
 */
export function phoneCountries(): string[] {
  const own = ["257", ...smsRoutes().map((r) => r.countryCode).filter((code) => code !== "257")];
  return defaultRoute() ? [...own, ...dialCodesByName().filter((code) => !own.includes(code))] : own;
}

/** Whether a number of this country code can be texted: it has a route of its own, or the default route takes it. */
export function hasRoute(code: string): boolean {
  return smsRoutes().some((route) => route.countryCode === code) || Boolean(defaultRoute() && isDialCode(code));
}

/** Forgets the cached routes so the next call re-reads env (tests). */
export function resetSmsRoutes() {
  cached = null;
  cachedDefault = undefined;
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
  if (best) return best;
  // No route of its own: the default one, when the number starts with a real country code.
  const fallback = defaultRoute();
  const code = fallback ? dialCodeOf(digits) : undefined;
  return fallback && code ? { ...fallback, countryCode: code } : undefined;
}

export function languageFor(to: string): Language {
  return routeFor(to)?.language ?? "fr";
}
