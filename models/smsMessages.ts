import mongoose from "mongoose";

/**
 * One SMS the app sent, and what became of it. Africa's Talking answers a send with a message id; the delivery
 * report that arrives later carries the same id. The text is not kept (some messages hold one-time codes).
 */
const smsMessageSchema = new mongoose.Schema(
  {
    messageId: String,
    to: String,
    ticket: mongoose.Types.ObjectId,
    /** "Accepted" or "Refused" at send time, then whatever the delivery report says (Success, Rejected, Failed...). */
    status: String,
    reason: String,
    networkCode: String,
    reportedAt: Date,
  },
  { timestamps: true }
);
smsMessageSchema.index({ messageId: 1 }, { unique: true, partialFilterExpression: { messageId: { $type: "string" } } });
smsMessageSchema.index({ ticket: 1, createdAt: -1 });
smsMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

export const smsMessageModel = mongoose.model("smsMessages", smsMessageSchema);
