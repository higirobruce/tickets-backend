import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { api, registerAndLogin, registerOrganiser, eventBody, dbId } from "./helpers";
import { smsMessageModel } from "../models/smsMessages";
import { ticketModel } from "../models/tickets";
import { send as provider } from "../services/sms/log";
import sendMessage, { resetSmsRoutes } from "../services/sms";
import { africasTalking } from "../services/sms/africastalking";
import { applyReport, recordSend, reportsConfigured } from "../services/smsReports";
import { issueTickets } from "../services/tickets";

// The "log" provider stands in for Africa's Talking: it answers the way a real send does.
vi.mock("../services/sms/log", () => ({ send: vi.fn() }));
const sendMock = provider as unknown as ReturnType<typeof vi.fn>;
const TOKEN = "test-report-token-0123456789";
const env = { ...process.env };
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
let ids = 0;

beforeEach(() => {
  Object.assign(process.env, { SMS_ROUTES: "257", SMS_257_PROVIDER: "log", SMS_REPORT_TOKEN: TOKEN });
  resetSmsRoutes();
  sendMock.mockReset();
  sendMock.mockImplementation(async () => ({ messageId: `ATXid_${++ids}`, accepted: true }));
});
afterAll(() => { process.env = { ...env }; resetSmsRoutes(); });

const report = (body: any, token = TOKEN) => api().post(`/sms/reports/${token}`).type("form").send(body);
const recorded = async (count: number) => vi.waitFor(async () => expect(await smsMessageModel.countDocuments()).toBe(count));

async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser();
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Buja Fest" }));
  const [ticket]: any = await issueTickets({ quantity: 1, event: dbId(event._id), phone: "25779000111" });
  const info = async () => (await api().get(`/events/${event._id}/tickets/${ticket.code}/sms`).set(bearer(owner.token))).body;
  return { admin, owner, event, ticket, info };
}

describe("remembering what was sent", () => {
  it("keeps the provider's message id with the ticket, and never the text", async () => {
    const w = await world();
    await recorded(1);
    const row: any = await smsMessageModel.findOne().lean();
    expect(row).toMatchObject({ to: "+25779000111", status: "Accepted" });
    expect(String(row.ticket)).toBe(String(w.ticket._id));
    expect(row.messageId).toMatch(/^ATXid_/);
    expect(JSON.stringify(row)).not.toContain("Buja Fest");
  });

  it("keeps a refusal with its reason, even without a message id", async () => {
    sendMock.mockImplementation(async () => ({ accepted: false, reason: "InsufficientBalance" }));
    sendMessage("+25779000111", "hi");
    sendMessage("+25779000222", "hi");
    await recorded(2);
    expect(await smsMessageModel.findOne({ to: "+25779000111" })).toMatchObject({ status: "Refused", reason: "InsufficientBalance" });
  });

  it("does not lose the send, or fail anything, when the provider says nothing back", async () => {
    sendMock.mockImplementation(async () => undefined);
    sendMessage("+25779000111", "hi");
    await new Promise((r) => setTimeout(r, 50));
    expect(await smsMessageModel.countDocuments()).toBe(0);
  });

  it("reads Africa's Talking's answer: the id when accepted, the reason when not", async () => {
    require("africastalking"); // so there is a cached copy to swap out
    const original = require.cache[require.resolve("africastalking")]!.exports;
    let recipient: any;
    require.cache[require.resolve("africastalking")]!.exports = () => ({ SMS: { send: async () => ({ SMSMessageData: { Recipients: recipient ? [recipient] : [], Message: "InvalidSenderId" } }) } });
    const quiet = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
    try {
      const send = africasTalking({ username: "u", apiKey: "k", credentialEnv: "x" });
      recipient = { status: "Success", statusCode: 101, messageId: "ATXid_ok" };
      expect(await send("25779000111", "hi")).toEqual({ messageId: "ATXid_ok", accepted: true, reason: undefined });
      recipient = { status: "InvalidPhoneNumber", statusCode: 403, messageId: "None" };
      expect(await send("25779000111", "hi")).toEqual({ messageId: undefined, accepted: false, reason: "InvalidPhoneNumber" });
      recipient = null;
      expect(await send("25779000111", "hi")).toMatchObject({ accepted: false, reason: "InvalidSenderId" });
    } finally {
      require.cache[require.resolve("africastalking")]!.exports = original;
      quiet.forEach((q) => q.mockRestore());
    }
  });
});

describe("the delivery report callback", () => {
  it("marks the message delivered, and the organiser sees it", async () => {
    const w = await world();
    await recorded(1);
    expect(await w.info()).toMatchObject({ reports: true, delivery: { state: "waiting", status: "Accepted" } });
    const { messageId } = (await smsMessageModel.findOne())!;
    const res = await report({ id: messageId, status: "Success", phoneNumber: "+25779000111", networkCode: "64203" });
    expect(res.status).toBe(200);
    expect((await w.info()).delivery).toMatchObject({ state: "delivered", status: "Success", to: "+25779000111" });
  });

  it("keeps why a message failed", async () => {
    const w = await world();
    await recorded(1);
    const { messageId } = (await smsMessageModel.findOne())!;
    await report({ id: messageId, status: "Rejected", failureReason: "UserInBlackList" });
    expect((await w.info()).delivery).toMatchObject({ state: "failed", status: "Rejected", reason: "UserInBlackList" });
  });

  it("does not let a late 'Buffered' undo a final answer, and lets a final one replace 'Sent'", async () => {
    await recordSend("+25779000111", { messageId: "ATXid_a", accepted: true });
    expect((await report({ id: "ATXid_a", status: "Sent" })).status).toBe(200);
    expect((await report({ id: "ATXid_a", status: "Success" })).status).toBe(200);
    expect((await report({ id: "ATXid_a", status: "Buffered" })).status).toBe(200);
    expect(await smsMessageModel.findOne({ messageId: "ATXid_a" })).toMatchObject({ status: "Success" });
    expect(await smsMessageModel.countDocuments()).toBe(1);
  });

  it("keeps the report's answer when it arrives before the send is recorded", async () => {
    await applyReport({ id: "ATXid_early", status: "Failed", failureReason: "DeliveryFailure", phoneNumber: "+25779000111" });
    await recordSend("+25779000111", { messageId: "ATXid_early", accepted: true });
    expect(await smsMessageModel.findOne({ messageId: "ATXid_early" })).toMatchObject({ status: "Failed", reason: "DeliveryFailure" });
    expect(await smsMessageModel.countDocuments()).toBe(1);
  });

  it("shows the latest SMS of a ticket, so a resend replaces an earlier failure", async () => {
    const w = await world();
    await recorded(1);
    await report({ id: (await smsMessageModel.findOne())!.messageId, status: "Rejected" });
    await api().post(`/events/${w.event._id}/tickets/${w.ticket.code}/sms`).set(bearer(w.owner.token)).send({});
    await recorded(2);
    expect((await w.info()).delivery).toMatchObject({ state: "waiting" });
  });

  it("is there only for whoever has the secret address", async () => {
    await recordSend("+25779000111", { messageId: "ATXid_a", accepted: true });
    for (const token of ["wrong-token-0123456789abcd", TOKEN.slice(0, -1), "x"]) expect((await report({ id: "ATXid_a", status: "Failed" }, token)).status, token).toBe(404);
    expect(await smsMessageModel.findOne()).toMatchObject({ status: "Accepted" });
    delete process.env.SMS_REPORT_TOKEN;
    expect(reportsConfigured()).toBe(false);
    expect((await report({ id: "ATXid_a", status: "Failed" })).status).toBe(404);
    process.env.SMS_REPORT_TOKEN = "short";
    expect((await report({ id: "ATXid_a", status: "Failed" }, "short")).status).toBe(404);
  });

  it("refuses what is not a report, including objects slipped into the fields", async () => {
    await recordSend("+25779000111", { messageId: "ATXid_a", accepted: true });
    expect((await report({})).status).toBe(400);
    expect((await report({ id: "ATXid_a" })).status).toBe(400);
    expect((await api().post(`/sms/reports/${TOKEN}`).send({ id: { $ne: null }, status: "Failed" })).status).toBe(400);
    expect(await smsMessageModel.findOne()).toMatchObject({ status: "Accepted" });
  });

  it("says nothing about delivery for a ticket sent before this was recorded", async () => {
    sendMock.mockImplementation(async () => undefined);
    const w = await world();
    expect((await w.info()).delivery).toBeNull();
    expect(await ticketModel.countDocuments()).toBe(1);
  });
});
