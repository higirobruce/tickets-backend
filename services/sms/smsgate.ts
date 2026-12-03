import type { SendResult } from "./result";
import { askProvider, SendError } from "./http";
import { plusNumber } from "./africastalking";

/**
 * SMSGate (https://sms-gate.app): an app on an Android phone sends the SMS from that phone's own number, so no
 * sender ID is needed. Meant for testing and small volumes. The login is the one the phone's app shows.
 */
export const SMSGATE_API = "https://api.sms-gate.app/3rdparty/v1";

export interface SmsGateConfig {
  username?: string;
  password?: string;
  /** Names the env vars in the "not set" error, without ever printing their values. */
  credentialEnv: string;
}

export const smsGateAuth = (username: string, password: string) => `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

export function smsGate(config: SmsGateConfig) {
  return async function send(to: string, message: string): Promise<SendResult> {
    if (!config.username || !config.password) {
      console.error(`SMS to ${to} not sent: ${config.credentialEnv} are not set`);
      return { accepted: false, reason: "SMS is not set up for this country" };
    }
    try {
      const res = await askProvider(
        "SMSGate",
        `${SMSGATE_API}/messages`,
        { Authorization: smsGateAuth(config.username, config.password), "Content-Type": "application/json" },
        JSON.stringify({ textMessage: { text: message }, phoneNumbers: [plusNumber(to)], withDeliveryReport: true })
      );
      // Not the whole answer: only what says what happened.
      console.log("SMS sent", JSON.stringify({ id: res?.id, state: res?.state }));
      const messageId = res?.id ? String(res.id) : undefined;
      const accepted = Boolean(messageId) && res.state !== "Failed";
      return { messageId, accepted, reason: accepted ? undefined : String(res?.recipients?.[0]?.error || "the phone did not take the message") };
    } catch (err: any) {
      const reason = err instanceof SendError ? err.message : "The SMS could not be sent";
      console.error(`SMS to ${to} failed: ${reason}${err instanceof SendError ? "" : ` (${err?.message})`}`);
      return { accepted: false, reason };
    }
  };
}
