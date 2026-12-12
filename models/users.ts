import mongoose from "mongoose";

export const phoneNumberSchema = new mongoose.Schema({
  countryCode: String,
  phone: String,
});


export const userSchema = new mongoose.Schema(
  {
    lastName: {
      type: String,
    },
    firstName: {
      type: String,
      required: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
    },
    otp: {
      type: String,
    },
    password: String,
    // Per-user salt for PBKDF2. Users created before this field existed have
    // none and are verified against the legacy shared salt.
    salt: String,
    profilePictureUrl: String,
    /** "en" or "fr", once they have chosen one on the website: for what is sent to them later. */
    language: String,
    /** "pending" | "active" | "deactivated"; none on older accounts, which are active. */
    status: String,
    /** Who changed the status, and when. */
    statusHistory: [{ _id: false, status: String, by: { type: mongoose.Types.ObjectId, ref: "users" }, at: Date }],
    // admin: platform operator, with everything. platform: the operator's people, with the rights below.
    // member: an organiser's own person, with the rights below, on that organiser's events. organiser: event owner. staff: gate. agent: confirms merchant payments.
    // Accounts created before roles existed have none and are treated as admin.
    role: { type: String, enum: ["admin", "platform", "member", "organiser", "staff", "agent"] },
    /** An organiser the platform has set to view only: they can look at everything of theirs but change nothing. */
    viewOnly: { type: Boolean, default: undefined },
    /** Platform users and members only (services/rights). */
    rights: { type: [String], default: undefined },
    /** Who gave which rights, and when. */
    accessHistory: { type: [{ _id: false, rights: [String], by: { type: mongoose.Types.ObjectId, ref: "users" }, at: Date }], default: undefined },
    /** Set when someone else gave this person a new password: who, and when. Logins made before then stop working. */
    passwordSet: { by: { type: mongoose.Types.ObjectId, ref: "users" }, at: Date },
    /** Invited by email and has not chosen a password yet. */
    invitePending: { type: Boolean, default: undefined },
    /** The events gate staff and agents are assigned to; they work on no others. */
    events: { type: [{ type: mongoose.Types.ObjectId, ref: "events" }], default: undefined },
    /** Gate staff and agents only: every event, new ones included. An organiser's staff get that organiser's events. */
    allEvents: { type: Boolean, default: undefined },
    /** Agents: the one place they sell at, and the merchant codes they confirm payments for. */
    pointOfSale: { type: mongoose.Types.ObjectId, ref: "points_of_sale" },
    merchants: { type: [{ type: mongoose.Types.ObjectId, ref: "merchants" }], default: undefined },
    organisation: String,
    /** For gate staff and members created by an organiser: the organiser whose events they work on. */
    organiser: { type: mongoose.Types.ObjectId, ref: "users" },
    /** Hashed one-time password-reset token or SMS code, with its expiry. */
    reset: { hash: String, expires: Date },
    phoneNumber: {
      type: phoneNumberSchema,
    },
  },
  { timestamps: true, strict: true }
);

export const userModel = mongoose.model("users", userSchema);
