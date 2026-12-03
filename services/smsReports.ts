import { timingSafeEqual } from "crypto";
import { smsMessageModel } from "../models/smsMessages";
import type { SendResult } from "./sms/result";

/** Statuses a message does not move on from. */
const FINAL = ["Success", "Rejected", "Failed", "AbsentSubscriber", "Expired"];
const MIN_TOKEN = 16;

const text = (value: unknown, max = 120) => (typeof value === "string" || typeof value === "number" ? String(value).slice(0, max) : "");

/** Delivery reports are taken only when SMS_REPORT_TOKEN is set, long enough not to be guessed. */
export function reportsConfigured() {
  return (process.env.SMS_REPORT_TOKEN || "").length >= MIN_TOKEN;
}

/** Africa's Talking does not sign its reports, so the callback address itself carries the secret. */
export function rightToken(given: string) {
  if (!reportsConfigured()) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(process.env.SMS_REPORT_TOKEN!);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Remembers what was sent. A report that got here first keeps its status. */
export async function recordSend(to: string, result: SendResult, ticket?: unknown) {
  const fields: any = { to };
  if (ticket) fields.ticket = ticket;
  const first = { status: result.accepted ? "Accepted" : "Refused", reason: result.reason };
  if (!result.messageId) return void (await smsMessageModel.create({ ...fields, ...first }));
  await smsMessageModel.updateOne({ messageId: result.messageId }, { $set: fields, $setOnInsert: first }, { upsert: true });
}

/** Pindo's statuses in the words Africa's Talking uses, which are the ones stored. */
const PINDO_STATUS: Record<string, string> = { DELIVRD: "Success", UNDELIV: "Failed", REJECTED: "Rejected", EXPIRED: "Expired", ACCEPTED: "Sent", UNKNOWN: "Unknown" };

/**
 * Applies one delivery report: Africa's Talking's (a form with `id`) or Pindo's (JSON with `sms_id`).
 * False when it lacks what a report must have.
 */
export async function applyReport(body: any) {
  const fromPindo = !body?.id && Boolean(body?.sms_id);
  const messageId = text(fromPindo ? body.sms_id : body?.id);
  const given = text(body?.status, 40);
  const status = fromPindo ? PINDO_STATUS[given] || given : given;
  if (!messageId || !status) return false;
  const set: any = { status, reason: text(body.failureReason), networkCode: text(body.networkCode, 20), reportedAt: new Date() };
  const final = FINAL.includes(status);
  try {
    // A late "Sent" or "Buffered" must not undo a final answer.
    await smsMessageModel.updateOne(
      { messageId, ...(final ? {} : { status: { $nin: FINAL } }) },
      { $set: set, $setOnInsert: { to: text(body.phoneNumber, 20) } },
      { upsert: true }
    );
  } catch (err: any) {
    if (err?.code !== 11000) throw err; // the message already has its final status
  }
  console.log(`SMS report ${messageId}: ${status}${set.reason ? ` (${set.reason})` : ""}`);
  return true;
}

export interface SmsDelivery {
  /** "delivered", "failed" (the network did not take it), "refused" (Africa's Talking did not) or "waiting". */
  state: "delivered" | "failed" | "refused" | "waiting";
  status: string;
  reason?: string;
  to?: string;
  at?: Date;
}

/** What became of the latest SMS for a ticket, or null for one sent before this was recorded. */
export async function ticketDelivery(ticket: any): Promise<SmsDelivery | null> {
  const last: any = await smsMessageModel.findOne({ ticket: ticket._id }).sort({ createdAt: -1, _id: -1 });
  if (!last) return null;
  const state = last.status === "Success" ? "delivered" : last.status === "Refused" ? "refused" : FINAL.includes(last.status) ? "failed" : "waiting";
  return { state, status: last.status, reason: last.reason || undefined, to: last.to, at: last.reportedAt || last.createdAt };
}
