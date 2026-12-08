import mongoose from "mongoose";

/**
 * One admission that a gate made while it could not reach the server, as it was reported afterwards. The
 * phone gives each a random `sid`, so that sending the same one again changes nothing: it is answered with
 * what was decided the first time. It also keeps who let whom in, and when, for the organiser's questions.
 */
export const gateScanSchema = new mongoose.Schema(
  {
    sid: { type: String, required: true, unique: true },
    event: { type: mongoose.Types.ObjectId, ref: "events", required: true },
    ticket: { type: mongoose.Types.ObjectId, ref: "tickets" },
    by: { type: mongoose.Types.ObjectId, ref: "users", required: true },
    code: String,
    people: Number,
    /** When the gate scanned it, by the phone's clock (never later than when it was received). */
    at: Date,
    /** What the server decided: { ok, refusal?, errorMessage?, entry?, ... }. */
    result: {},
  },
  { timestamps: true }
);

gateScanSchema.index({ event: 1, at: 1 });

export const gateScanModel = mongoose.model("gatescans", gateScanSchema);
