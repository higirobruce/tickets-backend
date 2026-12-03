import type { SendResult } from "./result";

/** Dev/test provider: prints the message instead of sending it, and says that it did not go. */
export async function send(to: string, text: string): Promise<SendResult> {
  console.log(`SMS[log] to ${to}: ${text}`);
  return { accepted: false, reason: "SMS is switched off for this country, so it was only written to the server log" };
}
