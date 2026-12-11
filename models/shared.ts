import mongoose from "mongoose";

export enum Currencies {
  rwf = "RWF",
  usd = "USD",
  eur = "EUR",
  bif = "BIF",
}

/** Lifecycle values shared by events and tickets. */
export enum Statuses {
  pending = "pending",
  ongoing = "ongoing",
  expired = "expired",
  cancelled = "cancelled",
  postponed = "postponed",
  upcoming = "upcoming",
  consumed = "consumed",
  sold = "sold",
  /** Tickets only: the payment was taken back, so the ticket no longer works or counts. */
  reversed = "reversed",
}

export const packageSchema = new mongoose.Schema({
  title: { type: String },
  currency: { type: String, default: Currencies.bif },
  price: { type: Number },
  soldOut: { type: Boolean, default: false },
  /** Maximum tickets for this package; unset means unlimited. */
  capacity: { type: Number },
  /** How many people one ticket of this package lets in; unset means one. */
  admits: { type: Number, min: 1, max: 100, validate: { validator: Number.isInteger, message: "admits must be a whole number" } },
  /** Tickets sold or reserved against the capacity. Maintained atomically by services/payments.ts. */
  sold: { type: Number, default: 0 },
});
