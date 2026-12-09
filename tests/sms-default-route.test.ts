import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import sendMessage, { routeFor, languageFor, phoneCountries, hasRoute, resetSmsRoutes } from "../services/sms";
import { isMobileIn, mobileHint, countryName } from "../services/sms/countries";
import { DIAL_CODES, dialCodeOf } from "../services/sms/dialCodes";
import { maskedPhone } from "../services/payments";
import { issueTickets } from "../services/tickets";
import { api } from "./helpers";
import { seedEvent } from "./helpers";

const env = { ...process.env };
const on = (extra: Record<string, string> = {}) => {
  Object.assign(process.env, { SMS_ROUTES: "257", SMS_257_PROVIDER: "log", SMS_DEFAULT_PROVIDER: "log", ...extra });
  resetSmsRoutes();
};
beforeEach(() => { delete process.env.SMS_ROUTES; delete process.env.SMS_DEFAULT_PROVIDER; resetSmsRoutes(); });
afterEach(() => { process.env = { ...env }; resetSmsRoutes(); });

describe("the default SMS route, for every country without one of its own", () => {
  it("is off until SMS_DEFAULT_PROVIDER is set, so other countries stay unrouted", () => {
    Object.assign(process.env, { SMS_ROUTES: "257", SMS_257_PROVIDER: "log" }); resetSmsRoutes();
    expect(routeFor("+447911123456")).toBeUndefined();
    expect(hasRoute("44")).toBe(false);
    expect(phoneCountries()).toEqual(["257"]);
  });

  it("takes any number that starts with a real country code, and reports that code", () => {
    on();
    expect(routeFor("+447911123456")?.countryCode).toBe("44");
    expect(routeFor("14155550123")?.countryCode).toBe("1");
    expect(routeFor("+254712345678")?.countryCode).toBe("254");
    expect(routeFor("+243812345678")?.countryCode).toBe("243");
    expect(routeFor("+99999")).toBeUndefined(); // not a country code
    expect(routeFor("")).toBeUndefined();
  });

  it("never takes over a country that has a route of its own", () => {
    on({ SMS_ROUTES: "257,250", SMS_250_PROVIDER: "log", SMS_250_LANG: "rw" });
    expect(routeFor("+25768191919")?.language).toBe("fr");
    expect(routeFor("+250788123456")?.language).toBe("rw");
    expect(routeFor("+250788123456")?.countryCode).toBe("250");
  });

  it("writes in French unless SMS_DEFAULT_LANG says otherwise", () => {
    on();
    expect(languageFor("+447911123456")).toBe("fr");
    on({ SMS_DEFAULT_LANG: "en" });
    expect(languageFor("+447911123456")).toBe("en");
    expect(languageFor("+254712345678")).toBe("en");
  });

  it("offers Burundi first, then the routed countries, then every other country by name", () => {
    on({ SMS_ROUTES: "257,250", SMS_250_PROVIDER: "log" });
    const list = phoneCountries();
    expect(list.slice(0, 2)).toEqual(["257", "250"]);
    expect(list).toHaveLength(DIAL_CODES.length);
    expect(new Set(list).size).toBe(list.length);
    expect(list[2]).toBe("93"); // Afghanistan, the first by name
    expect(list.indexOf("254")).toBeGreaterThan(list.indexOf("250"));
  });

  it("says which countries can be texted", () => {
    on();
    expect(hasRoute("257")).toBe(true);
    expect(hasRoute("44")).toBe(true);
    expect(hasRoute("999")).toBe(false);
    expect(hasRoute("")).toBe(false);
  });

  it("knows every country code from the first digits, with no code the start of another", () => {
    for (const [code] of DIAL_CODES) {
      expect(dialCodeOf(`${code}7911123456`), code).toBe(code);
      for (const [other] of DIAL_CODES) if (other !== code) expect(other.startsWith(code), `${code} / ${other}`).toBe(false);
    }
    expect(dialCodeOf("0447911")).toBeUndefined();
  });

  it("checks other countries' numbers by length, and refuses a leading 0", () => {
    expect(isMobileIn("44", "7911123456")).toBe(true);
    expect(isMobileIn("254", "712345678")).toBe(true);
    expect(isMobileIn("44", "07911123456")).toBe(false);
    expect(isMobileIn("44", "12345")).toBe(false);
    expect(isMobileIn("44", "1234567890123")).toBe(false);
    expect(isMobileIn("44", "79x1123456")).toBe(false);
    // the two countries whose numbers are known keep their own shape
    expect(isMobileIn("257", "79123456")).toBe(true);
    expect(isMobileIn("250", "788123456")).toBe(true);
    expect(isMobileIn("250", "688123456")).toBe(false);
    expect(mobileHint("44")).toBe("6 to 12 digits, not starting with 0");
    expect(countryName("44")).toBe("United Kingdom");
    expect(countryName("999")).toBe("+999");
  });

  it("masks a number of another country by its own code", () => {
    on();
    expect(maskedPhone("+447911123456")).toBe("+44 79••••56");
  });

  it("sends through the default route, and marks the ticket sent", async () => {
    on();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const event = await seedEvent({ title: "Bujumbura Live" });
    const [t]: any = await issueTickets({ quantity: 1, event: event._id, ticketPackage: event.packages[0], phone: "447911123456" });
    expect(t.smsStatus).toBe("sent");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("SMS[log] to +447911123456"));
    log.mockRestore();
  });

  it("with no credentials for the default provider, says so and does not throw", async () => {
    on({ SMS_DEFAULT_PROVIDER: "smsto" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await sendMessage("+447911123456", "hello");
    expect(result).toMatchObject({ accepted: false });
    expect(err).toHaveBeenCalledWith(expect.stringContaining("SMS_DEFAULT_SMSTO_API_KEY is not set"));
    err.mockRestore();
  });

  it("the forms are given the whole list", async () => {
    on();
    const { body } = await api().get("/payments/countries");
    expect(body.countries[0]).toBe("257");
    expect(body.countries).toContain("44");
    expect(body.countries).toHaveLength(DIAL_CODES.length);
  });
});
