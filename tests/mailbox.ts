import { drainOutbox, useTransport } from "../services/outbox";

/**
 * A mail server that only records. Turns email on for the test (SMTP_HOST and EMAIL_FROM set), and `flush()`
 * sends what the outbox holds, so a test can look at exactly what would have gone out.
 */
export function mailbox() {
  const sent: any[] = [];
  let fail: ((message: any) => Error | null) | null = null;
  const env = { host: process.env.SMTP_HOST, from: process.env.EMAIL_FROM, reply: process.env.EMAIL_REPLY_TO };
  return {
    sent,
    /** Make the next sends fail with whatever this returns (null lets them through). */
    failWith(f: ((message: any) => Error | null) | null) { fail = f; },
    on() {
      process.env.SMTP_HOST = "mail.test";
      process.env.EMAIL_FROM = "TikEventz <tickets@tikeventz.test>";
      delete process.env.EMAIL_REPLY_TO;
      useTransport({
        async sendMail(message: any) {
          const error = fail?.(message);
          if (error) throw error;
          sent.push(message);
          return { messageId: `<${sent.length}@mail.test>` };
        },
      });
    },
    off() {
      useTransport(null);
      for (const [key, value] of [["SMTP_HOST", env.host], ["EMAIL_FROM", env.from], ["EMAIL_REPLY_TO", env.reply]] as const) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    },
    reset() { sent.length = 0; fail = null; },
    flush: drainOutbox,
  };
}
