import mongoose from "mongoose";
import { Currencies, Statuses, packageSchema } from "./shared";
import { freeSlug } from "../services/slugs";

export { Currencies, Statuses, packageSchema };

export const eventSchema = new mongoose.Schema({
  /** The event's name in web addresses. Set once from the title, so shared links survive a new title. */
  slug: { type: String },
  imageUrl: {
    type: String,
    required: true,
  },
  title: {
    type: String,
    required: true,
  },
  /** When it starts. */
  date: {
    type: Date,
    required: true,
  },
  /** When it ends and ticket sales close. Events saved before this last a few hours (see services/eventTiming). */
  endDate: { type: Date },
  artist: {
    type: String,
    required: true,
  },
  description: {
    type: String,
  },
  location: {
    type: String,
    required: true,
  },
  packages: [{ type: packageSchema }],
  /** "cancelled" or "postponed" when someone said so; otherwise the dates alone decide the event's state. */
  status: {
    type: String,
    default: "scheduled",
  },
  owner: {
    type: mongoose.Types.ObjectId,
    ref: "users",
  },
  /** Unpublished events are drafts: visible to their owner only. */
  published: { type: Boolean, default: true },
}, { timestamps: true });

eventSchema.index({ owner: 1 });
eventSchema.index({ date: 1 });
eventSchema.index({ slug: 1 }, { unique: true, sparse: true });

eventSchema.pre("save", async function () {
  if (!this.slug) this.slug = await freeSlug(this.constructor as mongoose.Model<any>, this.title);
});

export const eventModel = mongoose.model("events", eventSchema);
