import mongoose from "mongoose";
import { packageSchema } from "./shared";

export enum PaymentStatuses {
  pending = "PENDING",
  issuing = "ISSUING",
  successful = "SUCCESSFUL",
  failed = "FAILED",
  expired = "EXPIRED",
  /** Was successful, then taken back by an admin. */
  reversed = "REVERSED",
}

/**
 * One record per payment request, whatever the provider. It is the source of
 * truth for what was bought (event, package, quantity) and whether tickets were
 * already issued, so polling the status more than once can never issue twice.
 * `payload` is what we sent; `momoPayload` holds the provider's raw response.
 */
export const paymentSchema = new mongoose.Schema(
  {
    refId: { type: String, required: true, unique: true },
    /** Records created before providers existed are all MoMo, hence the default. */
    provider: { type: String, default: "momo" },
    /** The provider's own transaction id, known once it reports the payment. */
    providerRef: String,
    amount: Number,
    currency: String,
    phone: String,
    /** Where the tickets' SMS go when the buyer asked for another number than the one that paid. */
    ticketPhone: String,
    status: { type: String, default: PaymentStatuses.pending },
    payload: {},
    momoPayload: {},
    event: { type: mongoose.Types.ObjectId, ref: "events" },
    ticketPackage: { type: packageSchema },
    quantity: { type: Number, default: 1 },
    tickets: [{ type: mongoose.Types.ObjectId, ref: "tickets" }],
    issueError: { type: String },
    /** True while this payment holds capacity on its package. */
    reserved: { type: Boolean, default: false },
    buyer: { name: String, email: String },
    /** The language the buyer chose on the website, for what they are sent. Unset on an agent's sale. */
    language: String,
    /** When the stale sweep last asked the provider about this payment; throttles re-verification. */
    lastVerifiedAt: Date,
    /** Merchant code payments: the merchant paid, as it was then, so a later change does not rewrite history. */
    merchant: { type: new mongoose.Schema({ code: String, name: String }) },
    /** Merchant code payments: the transaction ID the money was sent with. */
    transactionId: String,
    /** The same ID while the payment is waiting or paid, so one transaction can be used only once. */
    claimedTransactionId: String,
    /** True when an agent entered the payment themselves, for a buyer who called or came in. */
    direct: Boolean,
    /** What an agent or admin decided about a merchant payment, who, when, and what they saw. */
    decision: { type: String, enum: ["approve", "reject"] },
    reviewedBy: { type: mongoose.Types.ObjectId, ref: "users" },
    reviewedAt: Date,
    receivedAmount: Number,
    rejectionReason: String,
    /** Admin who expired a stuck pending payment by hand, and when. */
    releasedBy: { type: mongoose.Types.ObjectId, ref: "users" },
    releasedAt: Date,
    /** Who took a confirmed payment back, when, and why. */
    reversal: { type: new mongoose.Schema({ by: { type: mongoose.Types.ObjectId, ref: "users" }, at: Date, reason: String }, { _id: false }) },
  },
  { timestamps: true }
);

paymentSchema.index({ status: 1 });
paymentSchema.index({ provider: 1, providerRef: 1 });
paymentSchema.index({ claimedTransactionId: 1 }, { unique: true, sparse: true });

export const paymentModel = mongoose.model("payments", paymentSchema);
