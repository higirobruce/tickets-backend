import mongoose from "mongoose";
import { Currencies, Statuses, packageSchema } from "./shared";

export { Currencies, Statuses, packageSchema };

/** The tickets that count: all but those whose payment was reversed. */
export const LIVE_TICKETS = { status: { $ne: Statuses.reversed } };

export const ticketSchema = new mongoose.Schema(
  {
    /** An internal key. It names only tickets sold before `code`; never accepted for the others. */
    number: {
      type: Number,
      unique: true,
      required: true,
    },
    /** Random, so it cannot be guessed: what the buyer holds and the gate checks. */
    code: { type: String, unique: true, sparse: true },
    qrCode: {
      type: String,
      required: true,
    },
    ticketPackage: {
      type: packageSchema,
    },
    status: {
      type: String,
      default: Statuses.pending,
    },
    momoRef: {
      type: String,
    },
    event: {
      type: mongoose.Types.ObjectId,
      ref: "events",
    },
    /** When it was admitted at the gate. Tickets admitted before this was kept have none. */
    consumedAt: Date,
    /** Tickets that admit several people only: how many have come in so far. Used up once it reaches what the package admits. */
    admitted: Number,
    /** Each time people were let in on such a ticket: when, by whom, and how many. */
    entries: { type: [{ _id: false, at: Date, by: { type: mongoose.Types.ObjectId, ref: "users" }, count: Number }], default: undefined },
    consumedBy:{
      type: mongoose.Types.ObjectId,
      ref: "users",
    },
    momoPayload: {},
    /** Provider-neutral record of how the ticket was paid for. */
    payment: { provider: String, ref: String, amount: Number, currency: String, phone: String },
    buyer: { name: String, email: String },
    /** Issued by the organiser for free (press, guests); never counted as revenue. */
    complimentary: { type: Boolean, default: false },
    note: String,
    /** Who cancelled it, when and why: complimentary tickets cancelled by the organiser. */
    cancellation: { by: { type: mongoose.Types.ObjectId, ref: "users" }, at: Date, reason: String },
    /** "sent" | "unrouted" (no SMS route for the phone's country) | "none" (no phone). */
    smsStatus: String,
    /** Where the ticket's SMS went (digits, with the country code). Tickets bought online also hold it in `payment`. */
    phone: String,
    /** Each time an organiser sent the SMS again, to whom (digits) and by whom. */
    smsResends: { type: [{ at: Date, by: mongoose.Types.ObjectId, to: String }], default: undefined },
  },
  { timestamps: true }
);

ticketSchema.index({ event: 1, createdAt: -1 });

export const ticketModel = mongoose.model("tickets", ticketSchema);
