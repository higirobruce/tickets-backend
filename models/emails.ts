import mongoose from "mongoose";

export const EmailStatuses = { queued: "queued", sending: "sending", sent: "sent", failed: "failed" } as const;

/**
 * The outbox: every email the app sends is stored here first and sent by a background worker, so a slow or
 * broken mail server never holds up a purchase, a failed send is retried, and an organiser can see what happened.
 */
export const emailSchema = new mongoose.Schema(
  {
    /** "tickets" | "reset" | "invite" | "password-changed" | "activated" | "signup" | "signup-admin" | "payment-rejected" | "payment-reversed" | "tickets-cancelled" */
    kind: { type: String, required: true },
    to: { type: String, required: true },
    subject: { type: String, required: true },
    text: String,
    html: String,
    attachments: {
      type: [{ filename: String, contentType: String, cid: String, content: Buffer }],
      default: undefined,
    },
    status: { type: String, default: EmailStatuses.queued },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: () => new Date() },
    lockedAt: Date,
    sentAt: Date,
    /** Why the last attempt failed, in the mail server's words (never a password). */
    lastError: String,
    /** True when the mail server said the address cannot receive mail, so retrying is pointless. */
    permanent: Boolean,
    providerId: String,
    /** The tickets this email carries, so a ticket can show whether its email went out. */
    tickets: { type: [mongoose.Types.ObjectId], default: undefined },
    /** Sent on request of an organiser rather than when the ticket was bought. */
    resend: Boolean,
    by: mongoose.Types.ObjectId,
    /** Holds a link that gives access (a reset link): the body is erased once it is sent or given up on. */
    sensitive: Boolean,
  },
  { timestamps: true }
);

emailSchema.index({ status: 1, nextAttemptAt: 1 });
emailSchema.index({ tickets: 1, createdAt: -1 });
// Old rows go by themselves: two months is plenty to answer "did it arrive?".
emailSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 24 * 60 * 60 });

export const emailModel = mongoose.model("emails", emailSchema);
