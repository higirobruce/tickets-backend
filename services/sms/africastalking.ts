export interface AfricasTalkingConfig {
  username?: string;
  apiKey?: string;
  senderId?: string;
  /** Gets a short notice when a send fails; only the legacy route sets it by default. */
  fallbackNumber?: string;
  /** Names the env vars in the "not set" error, without ever printing their values. */
  credentialEnv: string;
}

import type { SendResult } from "./result";

/** The Africa's Talking library refuses numbers without the leading "+". */
export function plusNumber(to: string): string {
  const digits = String(to).replace(/\D/g, "");
  return `+${digits}`;
}

/**
 * Builds a send function for one route. The Africa's Talking client is
 * created on first send, so a missing key never crashes boot or route setup.
 */
export function africasTalking(config: AfricasTalkingConfig) {
  let smsService: any = null;

  function getSms() {
    if (smsService) return smsService;
    if (!config.apiKey || !config.username) {
      throw new Error(`${config.credentialEnv} are not set`);
    }
    const AfricasTalking = require("africastalking")({ apiKey: config.apiKey, username: config.username });
    smsService = AfricasTalking.SMS;
    return smsService;
  }

  return async function send(to: string, message: string, from?: string): Promise<SendResult> {
    let sms: any;
    try {
      sms = getSms();
    } catch (err) {
      console.error(`SMS to ${to} not sent:`, err);
      return { accepted: false, reason: "SMS is not set up for this country" };
    }

    try {
      // A sender ID goes out only when this route has one set (and approved); an unregistered one is refused as InvalidSenderId.
      const params: any = { to: plusNumber(to), message };
      if (config.senderId) params.from = config.senderId;
      const res = await sms.send(params);
      console.log("SMS sent", JSON.stringify(res));
      const data = res?.SMSMessageData;
      const recipient = data?.Recipients?.[0];
      if (data && !recipient) console.error(`SMS to ${to} refused by Africa's Talking: ${data.Message || "no reason given"}`);
      // 100 processed, 101 sent, 102 queued; anything else is a refusal ("InvalidPhoneNumber", "InsufficientBalance"...).
      const accepted = Boolean(recipient) && (recipient.status === "Success" || [100, 101, 102].includes(Number(recipient.statusCode)));
      return {
        messageId: recipient?.messageId && recipient.messageId !== "None" ? String(recipient.messageId) : undefined,
        accepted,
        reason: accepted ? undefined : String(recipient?.status || data?.Message || "no reason given"),
      };
    } catch (err) {
      console.error(`SMS to ${to} failed:`, err);
      if (config.fallbackNumber) {
        sms.send({ to: plusNumber(config.fallbackNumber), message: `Sending sms failed for ${to}` }).catch(() => {});
      }
      return { accepted: false, reason: "Africa's Talking could not be reached or refused the request" };
    }
  };
}
