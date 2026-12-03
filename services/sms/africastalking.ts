import type { SendResult } from "./result";

export interface AfricasTalkingConfig {
  username?: string;
  apiKey?: string;
  senderId?: string;
  /** Gets a short notice when a send fails; only the legacy route sets it by default. */
  fallbackNumber?: string;
  /** Names the env vars in the "not set" error, without ever printing their values. */
  credentialEnv: string;
}

/** How long an answer is waited for before the send is given up on. */
const TIMEOUT_MS = 15000;

/** Africa's Talking refuses numbers without the leading "+". */
export function plusNumber(to: string): string {
  const digits = String(to).replace(/\D/g, "");
  return `+${digits}`;
}

/**
 * The username decides the server: "sandbox" is the test one, every other account is live. It is chosen for each
 * send, so a test account on one route can never move another route to the test server (their library did that).
 */
export function endpointFor(username: string) {
  const host = username.toLowerCase() === "sandbox" ? "api.sandbox.africastalking.com" : "api.africastalking.com";
  return `https://${host}/version1/messaging`;
}

/** A failed send, in words fit to show an organiser. Nothing of the request, so never the API key. */
class SendError extends Error {}

async function post(username: string, apiKey: string, fields: Record<string, string>) {
  let status: number;
  let ok: boolean;
  let body: string;
  try {
    const res = await fetch(endpointFor(username), {
      method: "POST",
      headers: { apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, ...fields, bulkSMSMode: "1" }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    ({ status, ok } = res);
    body = await res.text();
  } catch (err: any) {
    if (err?.name === "TimeoutError") throw new SendError("Africa's Talking did not answer in time, so the message may or may not have gone");
    const code = err?.cause?.code;
    throw new SendError(`Africa's Talking could not be reached${code ? ` (${code})` : ""}`);
  }
  if (!ok) {
    // Their errors are a short sentence; a gateway's error page is not worth repeating.
    const said = body.trim().startsWith("<") ? "" : body.trim().replace(/\.+$/, "").slice(0, 150);
    throw new SendError(`Africa's Talking answered ${status}${said ? `: ${said}` : ""}`);
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new SendError("Africa's Talking gave an answer that could not be read");
  }
}

/**
 * Builds a send function for one route. A missing key never crashes boot or
 * route setup: the send says it is not set up.
 */
export function africasTalking(config: AfricasTalkingConfig) {
  return async function send(to: string, message: string, from?: string): Promise<SendResult> {
    const { username, apiKey } = config;
    if (!username || !apiKey) {
      console.error(`SMS to ${to} not sent: ${config.credentialEnv} are not set`);
      return { accepted: false, reason: "SMS is not set up for this country" };
    }

    try {
      // A sender ID goes out only when this route has one set (and approved); an unregistered one is refused as InvalidSenderId.
      const fields: Record<string, string> = { to: plusNumber(to), message };
      if (config.senderId) fields.from = config.senderId;
      const res = await post(username, apiKey, fields);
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
    } catch (err: any) {
      const reason = err instanceof SendError ? err.message : "The SMS could not be sent";
      // Only the words: an error object can carry the whole request, API key included.
      console.error(`SMS to ${to} failed: ${reason}${err instanceof SendError ? "" : ` (${err?.message})`}`);
      if (config.fallbackNumber) {
        post(username, apiKey, { to: plusNumber(config.fallbackNumber), message: `Sending sms failed for ${to}` }).catch(() => {});
      }
      return { accepted: false, reason };
    }
  };
}
