import mongoose from "mongoose";

/** A TikMoney merchant code money can be sent to, and who it is registered to. */
export const merchantSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    /** The organiser whose events it is for. Absent on those made before organisers kept their own: the platform's, shown on every event until an admin assigns them. */
    organiser: { type: mongoose.Types.ObjectId, ref: "users", index: true },
  },
  { timestamps: true }
);

export const merchantModel = mongoose.model("merchants", merchantSchema);

/** A place where agents sell, such as a bar or a kiosk. */
export const pointOfSaleSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    address: { type: String, required: true },
    /** As on a merchant: absent means the platform's, shown on every event until assigned. */
    organiser: { type: mongoose.Types.ObjectId, ref: "users", index: true },
  },
  { timestamps: true }
);

export const pointOfSaleModel = mongoose.model("points_of_sale", pointOfSaleSchema);
