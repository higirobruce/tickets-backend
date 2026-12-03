import type { SendResult } from "./result";
import { askProvider, SendError } from "./http";
import { plusNumber } from "./africastalking";

/** Pindo (Rwanda): https://docs.pindo.ai/docs/messaging/reference */
const URL = "https://api.pindo.io/v1/sms/";

export interface PindoConfig {
  token?: string;
  /** Pindo wants a sender on every message; a name of your own must be approved by them first. */
  sender?: string;
  /** Names the env var in the "not set" error, without ever printing its value. */
  credentialEnv: string;
}

/** The sender their documentation sends with, used until SMS_<code>_PINDO_SENDER names an approved one. */
export const PINDO_TEST_SENDER = "PindoTest";

export function pindo(config: PindoConfig) {
  return async function send(to: string, message: string): Promise<SendResult> {
    if (!config.token) {
      console.error(`SMS to ${to} not sent: ${config.credentialEnv} is not set`);
      return { accepted: false, reason: "SMS is not set up for this country" };
    }
    try {
      const res = await askProvider(
        "Pindo",
        URL,
        { Authorization: `Bearer ${config.token}`, Accept: "application/json", "Content-Type": "application/json" },
        JSON.stringify({ to: plusNumber(to), text: message, sender: config.sender || PINDO_TEST_SENDER })
      );
      console.log("SMS sent", JSON.stringify(res));
      // Their delivery reports name the message by this id.
      const messageId = res?.sms_id ? String(res.sms_id) : undefined;
      return { messageId, accepted: Boolean(messageId), reason: messageId ? undefined : "Pindo did not take the message" };
    } catch (err: any) {
      const reason = err instanceof SendError ? err.message : "The SMS could not be sent";
      console.error(`SMS to ${to} failed: ${reason}${err instanceof SendError ? "" : ` (${err?.message})`}`);
      return { accepted: false, reason };
    }
  };
}
