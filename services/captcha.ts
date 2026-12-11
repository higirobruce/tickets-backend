/**
 * Cloudflare Turnstile: a check that the person signing up is not a script. It is off until
 * TURNSTILE_SECRET_KEY is set, so nothing changes for sign-up until the keys are added.
 */

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const captchaOn = () => Boolean(process.env.TURNSTILE_SECRET_KEY);

/**
 * Whether Cloudflare accepts the token the form sent. A missing or refused token is a no.
 * If Cloudflare itself cannot be reached the answer is yes, so an outage there does not stop real people
 * signing up; the per-address and overall limits still apply.
 */
export async function captchaPassed(token: unknown, ip?: string) {
  if (!captchaOn()) return true;
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  try {
    const body = new URLSearchParams({ secret: process.env.TURNSTILE_SECRET_KEY as string, response: token });
    if (ip) body.set("remoteip", ip);
    const res = await fetch(VERIFY_URL, { method: "POST", body, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw Error(`Turnstile answered ${res.status}`);
    const answer: any = await res.json();
    return answer.success === true;
  } catch (err) {
    console.warn(`Captcha check could not be made, letting the sign-up through: ${(err as Error).message}`);
    return true;
  }
}
