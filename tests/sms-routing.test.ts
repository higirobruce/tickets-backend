import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import sendMessage, { routeFor, languageFor, resetSmsRoutes } from "../services/sms";
import { clip, smsSize, ticketText } from "../services/sms/templates";
import { issueTickets } from "../services/tickets";
import { seedEvent } from "./helpers";
const env = { ...process.env };
beforeEach(() => { delete process.env.SMS_ROUTES; resetSmsRoutes(); });
afterEach(() => { process.env = { ...env }; resetSmsRoutes(); });

describe("sms routing", () => {
  it("without SMS_ROUTES there is a single route, for Burundi, in French", () => {
    process.env.SMS_API_USERNAME = "u"; process.env.SMS_API_KEY = "k"; resetSmsRoutes();
    expect(routeFor("+25768191919")?.countryCode).toBe("257");
    expect(languageFor("+25768191919")).toBe("fr");
    expect(routeFor("+250788123456")).toBeUndefined();
  });
  it("SMS_ROUTES declares per-country routes with their own language", () => {
    Object.assign(process.env, { SMS_ROUTES: "250,257", SMS_250_PROVIDER: "log", SMS_257_PROVIDER: "log", SMS_257_LANG: "fr" }); resetSmsRoutes();
    expect(languageFor("+25768191919")).toBe("fr");
    expect(languageFor("+250788123456")).toBe("rw");
  });
  it("templates: rw unchanged, fr for Burundi, rn falls back to fr, en as the short layout", () => {
    const p = { eventTitle: "Bujumbura Live", ref: "K7QM-3FXD", link: "tikeventz.com/t/K7QM3FXD", packageTitle: "VIP", price: 7000, currency: "BIF", day: "Wed 2 Dec", venue: "Tanganyika Resort" };
    expect(ticketText("rw", p)).toBe("Ikaze mu gitaramo Bujumbura Live. Itike yanyu K7QM-3FXD mwayibona aha tikeventz.com/t/K7QM3FXD. Mwaguze VIP ticket - igura 7000 BIF");
    expect(ticketText("en", p)).toBe("Bujumbura Live ticket confirmed\nTicket: K7QM-3FXD\nCategory: VIP\nWed 2 Dec, Tanganyika Resort\nQR: tikeventz.com/t/K7QM3FXD\nShow at gate. Don't share.");
    expect(ticketText("fr", { ...p, day: "mer. 2 déc." })).toBe("Billet confirmé: Bujumbura Live\nBillet: K7QM-3FXD\nCatégorie: VIP\nmer. 2 déc., Tanganyika Resort\nQR: tikeventz.com/t/K7QM3FXD\nMontrez ce QR. Ne partagez pas.");
    expect(ticketText("rn", p)).toBe(ticketText("fr", p));
  });
  it("the short layout stays within one SMS for ordinary names, and long names are cut", () => {
    const p = { eventTitle: "Buja Fest 2025", ref: "K7QM-3FXD", link: "tikeventz.com/t/K7QM3FXD", packageTitle: "VIP", day: "Wed 2 Dec", venue: "Tanganyika Resort" };
    for (const lang of ["en", "fr"] as const) {
      const size = smsSize(ticketText(lang, { ...p, day: lang === "fr" ? "mer. 2 déc." : p.day }));
      expect(size).toMatchObject({ unicode: false, messages: 1 });
      expect(size.characters).toBeLessThanOrEqual(160);
    }
    const long = ticketText("en", { ...p, eventTitle: "A very long festival name that goes on and on and on", venue: "An enormous venue with a very long name indeed" });
    expect(long).toContain("A very long festival name that..");
    expect(long).toContain("An enormous venue with a v..");
    expect(long).toContain("tikeventz.com/t/K7QM3FXD"); // the link is never cut
    expect(clip("  spaced   out  ", 20)).toBe("spaced out");
  });
  it("counts characters and messages the way phones do", () => {
    expect(smsSize("hello")).toEqual({ characters: 5, unicode: false, perMessage: 160, messages: 1 });
    expect(smsSize("é à €")).toMatchObject({ characters: 6, unicode: false }); // the euro sign takes two places
    expect(smsSize("é à ç")).toMatchObject({ characters: 5, unicode: true }); // ç is not in the basic set
    expect(smsSize("a".repeat(160)).messages).toBe(1);
    expect(smsSize("a".repeat(161))).toMatchObject({ messages: 2, perMessage: 160 });
    expect(smsSize("a".repeat(307)).messages).toBe(3);
    expect(smsSize("Soirée 🎉")).toMatchObject({ unicode: true, perMessage: 70, characters: 8, messages: 1 });
    expect(smsSize("🎉".repeat(71)).messages).toBe(2);
  });
  it("an unrouted number does not block issue and marks the ticket", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const event = await seedEvent();
    const [t]: any = await issueTickets({ quantity: 1, event: event._id, ticketPackage: event.packages[0], phone: "250788123456" });
    expect(t.smsStatus).toBe("unrouted");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unrouted"));
    warn.mockRestore();
  });
  it("a routed number is sent through its route and marked sent", async () => {
    Object.assign(process.env, { SMS_ROUTES: "257", SMS_257_PROVIDER: "log", SMS_257_LANG: "fr" }); resetSmsRoutes();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const event = await seedEvent({ title: "Bujumbura Live" });
    const [t]: any = await issueTickets({ quantity: 1, event: event._id, ticketPackage: event.packages[0], phone: "25768191919" });
    expect(t.smsStatus).toBe("sent");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Billet confirmé: Bujumbura Live"));
    log.mockRestore();
  });
});
