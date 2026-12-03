import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { africasTalking, endpointFor, plusNumber } from "../services/sms/africastalking";

const LIVE = "https://api.africastalking.com/version1/messaging";
const SANDBOX = "https://api.sandbox.africastalking.com/version1/messaging";
const KEY = "atsk_secret-key-that-must-not-leak";

/** Stands in for Africa's Talking: records what is asked of it and answers as told. Nothing leaves the machine. */
let asked: { url: string; headers: any; fields: Record<string, string> }[];
let answer: () => Promise<{ status: number; body: string }>;
let printed: string[];

const accepted = (extra: any = {}) => async () => ({ status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [{ status: "Success", statusCode: 101, messageId: "ATXid_ok", ...extra }] } }) });

beforeEach(() => {
  asked = [];
  printed = [];
  answer = accepted();
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    asked.push({ url, headers: init.headers, fields: Object.fromEntries(new URLSearchParams(init.body)) });
    const { status, body } = await answer();
    return { status, ok: status >= 200 && status < 300, text: async () => body };
  });
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : String(a))).join(" ")); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const route = (username: string, extra: any = {}) => africasTalking({ username, apiKey: KEY, credentialEnv: "x", ...extra });

describe("africa's talking sender", () => {
  it("puts a + in front of the number", () => {
    expect(plusNumber("25779111111")).toBe("+25779111111");
    expect(plusNumber("+25779111111")).toBe("+25779111111");
    expect(plusNumber("+257 79 111 111")).toBe("+25779111111");
  });

  it("asks the test server only for the sandbox account", () => {
    expect(endpointFor("sandbox")).toBe(SANDBOX);
    expect(endpointFor("Sandbox")).toBe(SANDBOX);
    expect(endpointFor("oreste")).toBe(LIVE);
  });

  it("keeps a live route on the live server after a sandbox route has sent", async () => {
    const rwanda = route("oreste");
    const burundi = route("sandbox");
    await rwanda("250788000000", "one");
    await burundi("25779000000", "two");
    await rwanda("250788000000", "three");
    await burundi("25779000000", "four");
    expect(asked.map((a) => a.url)).toEqual([LIVE, SANDBOX, LIVE, SANDBOX]);
    expect(asked.map((a) => a.fields.username)).toEqual(["oreste", "sandbox", "oreste", "sandbox"]);
  });

  it("sends the number with the +, the key in its header and the route's own sender id", async () => {
    await route("oreste", { senderId: "TIKEVENTZ" })("25779111111", "hello", "OTHER");
    expect(asked[0].fields).toEqual({ username: "oreste", to: "+25779111111", message: "hello", from: "TIKEVENTZ", bulkSMSMode: "1" });
    expect(asked[0].headers).toMatchObject({ apiKey: KEY, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" });
  });

  it("sends no sender id when the route has none, whatever the caller asks for", async () => {
    await route("oreste")("25779111111", "hello", "TIKEVENTZ");
    expect(asked[0].fields).not.toHaveProperty("from");
  });

  it("reads the answer: the id when accepted, the reason when not", async () => {
    const send = route("oreste");
    expect(await send("25779000111", "hi")).toEqual({ messageId: "ATXid_ok", accepted: true, reason: undefined });
    answer = accepted({ status: "InvalidPhoneNumber", statusCode: 403, messageId: "None" });
    expect(await send("25779000111", "hi")).toEqual({ messageId: undefined, accepted: false, reason: "InvalidPhoneNumber" });
    answer = async () => ({ status: 201, body: JSON.stringify({ SMSMessageData: { Recipients: [], Message: "InvalidSenderId" } }) });
    expect(await send("25779000111", "hi")).toMatchObject({ accepted: false, reason: "InvalidSenderId" });
  });

  it("says what went wrong, and never writes the API key or the request to the log", async () => {
    const send = route("oreste");
    const failures: [() => Promise<any>, string][] = [
      [async () => ({ status: 401, body: "The supplied authentication is invalid" }), "Africa's Talking answered 401: The supplied authentication is invalid"],
      [async () => ({ status: 502, body: "<html><body>Bad gateway</body></html>" }), "Africa's Talking answered 502"],
      [async () => ({ status: 201, body: "not json" }), "Africa's Talking gave an answer that could not be read"],
      [async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }, "Africa's Talking could not be reached (ENOTFOUND)"],
      [async () => { throw Object.assign(new Error("aborted"), { name: "TimeoutError" }); }, "Africa's Talking did not answer in time, so the message may or may not have gone"],
    ];
    for (const [fails, reason] of failures) {
      answer = fails;
      expect(await send("25779000111", "a private message")).toEqual({ accepted: false, reason });
    }
    expect(printed.join("\n")).toContain("401");
    expect(printed.join("\n")).not.toContain(KEY);
    expect(printed.join("\n")).not.toContain("a private message");
  });

  it("tells the fallback number about a failed send", async () => {
    answer = async () => ({ status: 500, body: "" });
    await route("oreste", { fallbackNumber: "25779999999" })("25779000111", "hi");
    expect(asked.map((a) => a.fields.to)).toEqual(["+25779000111", "+25779999999"]);
  });

  it("does not call anything without a key", async () => {
    const send = africasTalking({ username: "oreste", credentialEnv: "SMS_250_API_KEY" });
    expect(await send("250788000000", "hi")).toEqual({ accepted: false, reason: "SMS is not set up for this country" });
    expect(asked).toHaveLength(0);
  });
});
