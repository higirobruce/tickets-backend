import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { paymentModel } from "../models/payments";
import { userModel } from "../models/users";
import { isObjectId } from "./slugs";
import { tr } from "./i18n";

/** What a buyer or an agent sees of a merchant. */
export const merchantView = (m: any) => ({ _id: m._id, code: m.code, name: m.name });

/** Every merchant, by name. */
export async function merchantList() {
  return (await merchantModel.find().sort({ name: 1, _id: 1 })).map(merchantView);
}

/**
 * The merchant a payment was sent to: the one named, or the only one there is when none is named.
 * Null when that is not a merchant.
 */
export async function paidMerchant(id: unknown) {
  if (id === undefined || id === null || id === "") {
    const all = await merchantModel.find().limit(2);
    return all.length === 1 ? merchantView(all[0]) : null;
  }
  const found = isObjectId(String(id)) ? await merchantModel.findById(String(id)) : null;
  return found ? merchantView(found) : null;
}

/** An agent's point of sale and merchant codes as sent, or why they cannot be used. */
export async function agentAssignment(body: any): Promise<{ error: string } | { pointOfSale: string; merchants: string[] }> {
  const pointOfSale = String(body?.pointOfSale ?? "");
  if (!isObjectId(pointOfSale) || !(await pointOfSaleModel.exists({ _id: pointOfSale }))) {
    return { error: tr("Choose the agent's point of sale") };
  }
  const merchants = Array.isArray(body?.merchants) ? [...new Set<string>(body.merchants.map(String))] : [];
  if (!merchants.length || !merchants.every(isObjectId) || (await merchantModel.countDocuments({ _id: { $in: merchants } })) !== merchants.length) {
    return { error: tr("Choose at least one merchant code") };
  }
  return { pointOfSale, merchants };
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
