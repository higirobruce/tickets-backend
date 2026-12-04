import type { SendResult } from "./result";
import { askProvider, SendError } from "./http";
import { plusNumber } from "./africastalking";

/** SMS.to: https://developers.sms.to/ */
const URL = "https://api.sms.to/sms/send";

export interface SmsToConfig {
  apiKey?: string;
  /** The name the message shows as sent by. Left out, SMS.to uses the account's own. */
  sender?: string;
  /** Where this message's delivery reports go. Ending in #json makes them arrive as JSON. */
  reportUrl?: string;
  /** Names the env var in the "not set" error, without ever printing its value. */
  credentialEnv: string;
}

export function smsTo(config: SmsToConfig) {
  return async function send(to: string, message: string): Promise<SendResult> {
    if (!config.apiKey) {
      console.error(`SMS to ${to} not sent: ${config.credentialEnv} is not set`);
      return { accepted: false, reason: "SMS is not set up for this country" };
    }
    try {
      const res = await askProvider(
        "SMS.to",
        URL,
        { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
        // An empty sender or report address is not sent at all.
        JSON.stringify({ to: plusNumber(to), message, sender_id: config.sender || undefined, callback_url: config.reportUrl || undefined })
      );
      // Only these two: the report address carries a secret, should an answer ever repeat it.
      console.log("SMS sent", JSON.stringify({ message_id: res?.message_id, success: res?.success }));
      const messageId = res?.success && res?.message_id ? String(res.message_id) : undefined;
      return { messageId, accepted: Boolean(messageId), reason: messageId ? undefined : String(res?.message || "SMS.to did not take the message").slice(0, 150) };
    } catch (err: any) {
      const reason = err instanceof SendError ? err.message : "The SMS could not be sent";
      console.error(`SMS to ${to} failed: ${reason}${err instanceof SendError ? "" : ` (${err?.message})`}`);
      return { accepted: false, reason };
    }
  };
}
