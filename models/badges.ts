import mongoose from "mongoose";

/** A badge for a member of an event's staff (security, media, ...), with the code its QR carries. */
export const badgeSchema = new mongoose.Schema(
  {
    event: { type: mongoose.Types.ObjectId, ref: "events", required: true },
    /** What is printed and said aloud, like "BF25-SEC-0042". A label: it is not what the QR holds. */
    staffId: { type: String, required: true },
    /** Random, so it cannot be guessed. The QR holds a link with it; replacing it kills a lost badge. */
    token: { type: String, required: true, unique: true },
    fullName: { type: String, required: true },
    /** One of the role keys in services/badges. */
    role: { type: String, required: true },
    organisation: { type: String, default: "In-house" },
    /** Zones for this person alone; otherwise the role's zones for the event apply. */
    zones: { type: [String], default: undefined },
    /** File name of the photo in the private folder. */
    photo: { type: String },
    status: { type: String, enum: ["active", "revoked"], default: "active" },
    revokedAt: { type: Date },
    revokedBy: { type: mongoose.Types.ObjectId, ref: "users" },
    revokeReason: { type: String },
    reissuedAt: { type: Date },
    createdBy: { type: mongoose.Types.ObjectId, ref: "users" },
  },
  { timestamps: true }
);

badgeSchema.index({ event: 1, staffId: 1 }, { unique: true });
badgeSchema.index({ event: 1, createdAt: -1 });

export const badgeModel = mongoose.model("badges", badgeSchema);

/** One scan of a staff badge at a gate. Kept apart from tickets. */
export const badgeScanSchema = new mongoose.Schema({
  event: { type: mongoose.Types.ObjectId, ref: "events", required: true },
  badge: { type: mongoose.Types.ObjectId, ref: "badges", required: true },
  scannedBy: { type: mongoose.Types.ObjectId, ref: "users" },
  /** "valid", "revoked", or "wrong-event" when the gate is set to another event. */
  result: { type: String, required: true },
  at: { type: Date, default: Date.now },
});

badgeScanSchema.index({ event: 1, at: -1 });
badgeScanSchema.index({ badge: 1, at: -1 });

export const badgeScanModel = mongoose.model("badgeScans", badgeScanSchema);
