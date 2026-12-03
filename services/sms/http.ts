/** How long a provider's answer is waited for before the send is given up on. */
const TIMEOUT_MS = 15000;

/** A failed send, in words fit to show an organiser. Nothing of the request, so never the key. */
export class SendError extends Error {}

/** POSTs to an SMS provider and reads its JSON answer; any failure comes out as a SendError naming `who`. */
export async function askProvider(who: string, url: string, headers: Record<string, string>, body: string): Promise<any> {
  let status: number;
  let ok: boolean;
  let text: string;
  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    ({ status, ok } = res);
    text = await res.text();
  } catch (err: any) {
    if (err?.name === "TimeoutError") throw new SendError(`${who} did not answer in time, so the message may or may not have gone`);
    const code = err?.cause?.code;
    throw new SendError(`${who} could not be reached${code ? ` (${code})` : ""}`);
  }
  if (!ok) {
    const said = errorWords(text);
    throw new SendError(`${who} answered ${status}${said ? `: ${said}` : ""}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SendError(`${who} gave an answer that could not be read`);
  }
}

/** The short sentence in an error answer. A gateway's error page is not worth repeating. */
function errorWords(text: string) {
  let said = text.trim();
  if (said.startsWith("<")) return "";
  try {
    const json = JSON.parse(said);
    const message = json?.message ?? json?.error ?? json?.errorMessage;
    if (typeof message === "string") said = message;
  } catch {
    // Not JSON: the text is the sentence.
  }
  return said.replace(/\.+$/, "").slice(0, 150);
}
