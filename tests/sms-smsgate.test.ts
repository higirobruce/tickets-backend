import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { api } from "./helpers";
import { smsGate } from "../services/sms/smsgate";
import { resetSmsRoutes, routeFor } from "../services/sms/routes";
import { smsMessageModel } from "../models/smsMessages";
import { recordSend } from "../services/smsReports";

const PASSWORD = "phone-password-that-must-not-leak";
const REPORT = "test-report-token-0123456789";
const env = { ...process.env };

/** Stands in for SMSGate's cloud. Nothing leaves the machine. */
let asked: { url: string; headers: any; body: any }[];
let answer: { status: number; body: string };
let printed: string[];
const realFetch = global.fetch;

beforeEach(() => {
  asked = [];
  printed = [];
  answer = { status: 202, body: JSON.stringify({ id: "gate-1", state: "Pending", recipients: [{ phoneNumber: "+250788000111", state: "Pending" }] }) };
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    if (!String(url).includes("sms-gate.app")) return realFetch(url, init);
    asked.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return new Response(answer.body, { status: answer.status });
  });
  for (const method of ["log", "error"] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(args.map(String).join(" ")); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
afterAll(() => { process.env = { ...env }; resetSmsRoutes(); });

const send = () => smsGate({ username: "ABC123", password: PASSWORD, credentialEnv: "x" })("250788000111", "hello");

describe("smsgate sender", () => {
  it("asks the phone's cloud to send, asking for a delivery report", async () => {
    expect(await send()).toEqual({ messageId: "gate-1", accepted: true, reason: undefined });
    expect(asked[0].url).toBe("https://api.sms-gate.app/3rdparty/v1/messages");
    expect(asked[0].headers.Authorization).toBe(`Basic ${Buffer.from(`ABC123:${PASSWORD}`).toString("base64")}`);
    expect(asked[0].body).toEqual({ textMessage: { text: "hello" }, phoneNumbers: ["+250788000111"], withDeliveryReport: true });
  });

  it("says why when refused, and never logs the password or the text", async () => {
    answer = { status: 401, body: JSON.stringify({ message: "Unauthorized" }) };
    expect(await send()).toEqual({ accepted: false, reason: "SMSGate answered 401: Unauthorized" });
    answer = { status: 202, body: JSON.stringify({ id: "gate-2", state: "Failed", recipients: [{ state: "Failed", error: "No SIM" }] }) };
    expect(await send()).toMatchObject({ accepted: false, reason: "No SIM" });
    expect(printed.join("\n")).not.toContain(PASSWORD);
    expect(printed.join("\n")).not.toContain("hello");
  });

  it("calls nothing without a login", async () => {
    expect(await smsGate({ credentialEnv: "x" })("250788000111", "hi")).toMatchObject({ accepted: false });
    expect(asked).toHaveLength(0);
  });

  it("is chosen per country with its own login", async () => {
    Object.assign(process.env, { SMS_ROUTES: "250", SMS_250_PROVIDER: "smsgate", SMS_250_SMSGATE_USERNAME: "ABC123", SMS_250_SMSGATE_PASSWORD: PASSWORD, SMS_250_SENDER_ID: "ATNAME" });
    resetSmsRoutes();
    expect(routeFor("+250788000111")!.senderId).toBeUndefined();
    await routeFor("+250788000111")!.send("+250788000111", "hi", "TIKEVENTZ");
    expect(asked).toHaveLength(1);
  });
});

describe("smsgate delivery reports", () => {
  const event = (name: string, payload: any) => api().post(`/sms/reports/${REPORT}`).send({ deviceId: "d", id: "e", webhookId: "w", event: name, payload });
  const row = (messageId: string) => smsMessageModel.findOne({ messageId });

  it("reads sent, delivered and failed, with the reason", async () => {
    process.env.SMS_REPORT_TOKEN = REPORT;
    await recordSend("+250788000111", { messageId: "gate-a", accepted: true });
    expect((await event("sms:sent", { messageId: "gate-a", recipient: "+250788000111" })).status).toBe(200);
    expect(await row("gate-a")).toMatchObject({ status: "Sent" });
    expect((await event("sms:delivered", { messageId: "gate-a", recipient: "+250788000111" })).status).toBe(200);
    expect(await row("gate-a")).toMatchObject({ status: "Success" });
    await recordSend("+250788000111", { messageId: "gate-b", accepted: true });
    await event("sms:failed", { messageId: "gate-b", reason: "Network error" });
    expect(await row("gate-b")).toMatchObject({ status: "Failed", reason: "Network error" });
  });

  it("takes another event without keeping anything, so the phone does not retry it", async () => {
    process.env.SMS_REPORT_TOKEN = REPORT;
    const before = await smsMessageModel.countDocuments();
    expect((await event("sms:received", { messageId: "x", message: "a reply" })).status).toBe(200);
    expect(await smsMessageModel.countDocuments()).toBe(before);
  });
});
