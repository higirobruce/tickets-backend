import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { api } from "./helpers";
import { smsTo } from "../services/sms/smsto";
import { resetSmsRoutes, routeFor } from "../services/sms/routes";
import { smsMessageModel } from "../models/smsMessages";
import { recordSend } from "../services/smsReports";

const KEY = "smsto-secret-key-that-must-not-leak";
const REPORT = "test-report-token-0123456789";
const env = { ...process.env };

/** Stands in for SMS.to. Nothing leaves the machine. */
let asked: { url: string; headers: any; body: any }[];
let answer: { status: number; body: string };
let printed: string[];
const realFetch = global.fetch;

beforeEach(() => {
  asked = [];
  printed = [];
  answer = { status: 200, body: JSON.stringify({ message: "Message is queued for sending! Please check report for update", success: true, message_id: "st_1" }) };
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    if (!String(url).includes("sms.to")) return realFetch(url, init);
    asked.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(answer.body, { status: answer.status });
  });
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.map(String).join(" ")); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(() => { process.env = { ...env }; resetSmsRoutes(); });

const send = (extra: any = {}) => smsTo({ apiKey: KEY, credentialEnv: "SMS_257_SMSTO_API_KEY", ...extra })("25779000111", "hello");

describe("sms.to sender", () => {
  it("sends the way their documentation says, leaving out what is not set", async () => {
    expect(await send()).toEqual({ messageId: "st_1", accepted: true, reason: undefined });
    await send({ sender: "TIKEVENTZ", reportUrl: "https://api.example.com/sms/reports/abc#json" });
    expect(asked[0].url).toBe("https://api.sms.to/sms/send");
    expect(asked[0].headers).toMatchObject({ Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" });
    expect(asked.map((a) => a.body)).toEqual([
      { to: "+25779000111", message: "hello" },
      { to: "+25779000111", message: "hello", sender_id: "TIKEVENTZ", callback_url: "https://api.example.com/sms/reports/abc#json" },
    ]);
  });

  it("says why when refused, and never logs the key", async () => {
    answer = { status: 401, body: JSON.stringify({ success: false, message: "Invalid API Key or Token", data: [] }) };
    expect(await send()).toEqual({ accepted: false, reason: "SMS.to answered 401: Invalid API Key or Token" });
    answer = { status: 200, body: JSON.stringify({ success: false, message: "Invalid message or recipient details" }) };
    expect(await send()).toEqual({ messageId: undefined, accepted: false, reason: "Invalid message or recipient details" });
    expect(printed.join("\n")).not.toContain(KEY);
  });

  it("calls nothing without a key", async () => {
    expect(await smsTo({ credentialEnv: "x" })("25779000111", "hi")).toMatchObject({ accepted: false });
    expect(asked).toHaveLength(0);
  });

  const route = async (extra: any) => {
    Object.assign(process.env, { SMS_ROUTES: "257", SMS_257_PROVIDER: "smsto", SMS_257_SMSTO_API_KEY: KEY, SMS_257_SENDER_ID: "ATNAME", ...extra });
    resetSmsRoutes();
    await routeFor("+25779000111")!.send("+25779000111", "hi", "TIKEVENTZ");
  };

  it("is chosen per country, and is given the report address once reports are set up on https", async () => {
    await route({ SMS_REPORT_TOKEN: REPORT, TICKETS_BCKEND_URL: "https://api.example.com/" });
    expect(asked[0].body.sender_id).toBeUndefined(); // Africa's Talking's sender id is not SMS.to's
    expect(asked[0].body.callback_url).toBe(`https://api.example.com/sms/reports/${REPORT}#json`);
    expect(printed.join("\n")).not.toContain(REPORT);

    await route({ SMS_REPORT_TOKEN: REPORT, TICKETS_BCKEND_URL: "http://localhost:8081" });
    await route({ SMS_REPORT_TOKEN: "", TICKETS_BCKEND_URL: "https://api.example.com" });
    expect(asked.slice(1).map((a) => a.body.callback_url)).toEqual([undefined, undefined]);
  });
});

describe("sms.to delivery reports", () => {
  const report = (body: any) => api().post(`/sms/reports/${REPORT}`).send(body);
  const stored = async (messageId: string) => (await smsMessageModel.findOne({ messageId }))!;
  beforeEach(() => { process.env.SMS_REPORT_TOKEN = REPORT; });

  it("takes their report and keeps it in the same words as the others", async () => {
    for (const [given, kept] of [["DELIVERED", "Success"], ["SENT", "Sent"], ["FAILED", "Failed"], ["REJECTED", "Rejected"], ["NO_FUNDS", "Failed"], ["UNSUBSCRIBED", "Rejected"], ["EXPIRED", "Unknown"]]) {
      const messageId = `st_${given}`;
      await recordSend("+25779000111", { messageId, accepted: true });
      const res = await report({ trackingId: "t", messageId, phone: "+25779000111", status: given, parts: 1, price: 0.2 });
      expect(res.status, given).toBe(200);
      expect((await stored(messageId)).status, given).toBe(kept);
    }
    expect((await stored("st_NO_FUNDS")).reason).toBe("NO_FUNDS");
  });

  it("keeps their words for a failure, and a late SENT does not undo a delivery", async () => {
    await report({ messageId: "st_why", phone: "+25779000111", status: "FAILED", errorCode: "2", errorMessage: "Unknown Base Station" });
    expect((await stored("st_why")).reason).toBe("Unknown Base Station");
    await report({ messageId: "st_late", status: "DELIVERED" });
    await report({ messageId: "st_late", status: "SENT" });
    expect((await stored("st_late")).status).toBe("Success");
  });

  it("takes it as a form too", async () => {
    const res = await api().post(`/sms/reports/${REPORT}`).type("form").send({ messageId: "st_form", phone: "+25779000111", status: "DELIVERED" });
    expect(res.status).toBe(200);
    expect((await stored("st_form")).status).toBe("Success");
  });
});
