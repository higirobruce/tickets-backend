import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { api } from "./helpers";
import { pindo } from "../services/sms/pindo";
import { resetSmsRoutes, routeFor } from "../services/sms/routes";
import { smsMessageModel } from "../models/smsMessages";
import { recordSend } from "../services/smsReports";

const TOKEN = "pindo-secret-token-that-must-not-leak";
const REPORT = "test-report-token-0123456789";
const env = { ...process.env };

/** Stands in for Pindo. Nothing leaves the machine. */
let asked: { url: string; headers: any; body: any }[];
let answer: { status: number; body: string };
let printed: string[];
const realFetch = global.fetch;

beforeEach(() => {
  asked = [];
  printed = [];
  answer = { status: 201, body: JSON.stringify({ sms_id: "out_sms_1", status: "sent", to: "+250788000111", total_cost: 0.006 }) };
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    if (!String(url).includes("pindo.io")) return realFetch(url, init);
    asked.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(answer.body, { status: answer.status });
  });
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.map(String).join(" ")); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(() => { process.env = { ...env }; resetSmsRoutes(); });

const send = (extra: any = {}) => pindo({ token: TOKEN, credentialEnv: "SMS_250_PINDO_TOKEN", ...extra })("250788000111", "hello");

describe("pindo sender", () => {
  it("sends the way their documentation says, with the test sender until one is named", async () => {
    expect(await send()).toEqual({ messageId: "out_sms_1", accepted: true, reason: undefined });
    await send({ sender: "TIKEVENTZ" });
    expect(asked[0].url).toBe("https://api.pindo.io/v1/sms/");
    expect(asked[0].headers).toMatchObject({ Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" });
    expect(asked.map((a) => a.body)).toEqual([{ to: "+250788000111", text: "hello", sender: "PindoTest" }, { to: "+250788000111", text: "hello", sender: "TIKEVENTZ" }]);
  });

  it("says why when refused, and never logs the token", async () => {
    answer = { status: 401, body: JSON.stringify({ message: "Unauthorized access. Check your token." }) };
    expect(await send()).toEqual({ accepted: false, reason: "Pindo answered 401: Unauthorized access. Check your token" });
    answer = { status: 409, body: "Number is from an unsupported telco." };
    expect(await send()).toEqual({ accepted: false, reason: "Pindo answered 409: Number is from an unsupported telco" });
    expect(printed.join("\n")).not.toContain(TOKEN);
  });

  it("calls nothing without a token", async () => {
    expect(await pindo({ credentialEnv: "x" })("250788000111", "hi")).toMatchObject({ accepted: false });
    expect(asked).toHaveLength(0);
  });

  it("is chosen per country, beside Africa's Talking for the others", async () => {
    Object.assign(process.env, { SMS_ROUTES: "257,250", SMS_257_PROVIDER: "log", SMS_250_PROVIDER: "pindo", SMS_250_PINDO_TOKEN: TOKEN, SMS_250_SENDER_ID: "ATNAME" });
    resetSmsRoutes();
    await routeFor("+250788000111")!.send("+250788000111", "hi", "TIKEVENTZ");
    expect(asked).toHaveLength(1);
    expect(asked[0].body.sender).toBe("PindoTest"); // Africa's Talking's sender id is not Pindo's
  });
});

describe("pindo delivery reports", () => {
  const report = (body: any) => api().post(`/sms/reports/${REPORT}`).send(body);

  it("takes their JSON report and keeps it in the same words as the others", async () => {
    process.env.SMS_REPORT_TOKEN = REPORT;
    for (const [given, stored] of [["DELIVRD", "Success"], ["UNDELIV", "Failed"], ["REJECTED", "Rejected"], ["EXPIRED", "Expired"], ["ACCEPTED", "Sent"]]) {
      const messageId = `out_sms_${given}`;
      await recordSend("+250788000111", { messageId, accepted: true });
      const res = await report({ sms_id: messageId, status: given, modified_at: "2026-12-03T09:04:31", retries_count: 0 });
      expect(res.status, given).toBe(200);
      expect((await smsMessageModel.findOne({ messageId }))!.status).toBe(stored);
    }
  });
});
