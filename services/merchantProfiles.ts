import { merchantModel } from "../models/merchants";
import { paymentModel } from "../models/payments";
import { userModel } from "../models/users";
import { isObjectId } from "./slugs";
import { merchantsFor } from "./salesOwners";

/** What a buyer or an agent sees of a merchant. */
export const merchantView = (m: any) => ({ _id: m._id, code: m.code, name: m.name });

/** The merchants buyers may pay to for an event of `owner`: that organiser's and the platform's. With no event, only the platform's. */
export async function merchantList(owner?: unknown) {
  return (await merchantModel.find(merchantsFor(owner)).sort({ name: 1, _id: 1 })).map(merchantView);
}

/** Every merchant, whoever it belongs to: for the platform's own people. */
export async function allMerchants() {
  return (await merchantModel.find().sort({ name: 1, _id: 1 })).map(merchantView);
}

/**
 * The merchant a payment was sent to, among those for an event of `owner`: the one named, or the only one there is
 * when none is named.
 * Null when that is not a merchant.
 */
export async function paidMerchant(id: unknown, owner?: unknown) {
  const mine = merchantsFor(owner);
  if (id === undefined || id === null || id === "") {
    const all = await merchantModel.find(mine).limit(2);
    return all.length === 1 ? merchantView(all[0]) : null;
  }
  const found = isObjectId(String(id)) ? await merchantModel.findOne({ _id: String(id), ...mine }) : null;
  return found ? merchantView(found) : null;
}

/**
 * A server set up with TIKMONEY_MERCHANT_CODE before merchants had profiles gets one made from it. Its
 * merchant payments and its agents go with it, so nothing waiting is lost sight of. Does nothing once any
 * merchant exists, so it is safe to run at every start.
 */
export async function adoptConfiguredMerchant() {
  const code = process.env.TIKMONEY_MERCHANT_CODE?.trim();
  if (!code || (await merchantModel.exists({}))) return false;
  const merchant = await merchantModel.create({ code, name: "TikMoney" });
  await paymentModel.updateMany({ provider: "merchant", "merchant._id": { $exists: false } }, { $set: { merchant: merchantView(merchant) } });
  await userModel.updateMany({ role: "agent", "merchants.0": { $exists: false } }, { $set: { merchants: [merchant._id] } });
  return true;
}
