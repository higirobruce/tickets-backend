import { userModel } from "../models/users";
import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { accountPhone } from "./accounts";
import { msg } from "./i18n";

/**
 * Whether buyers may pay on the website. Off unless ONLINE_PAYMENTS says otherwise: tickets are then
 * bought from agents, who record each payment on their own desk.
 */
export const onlinePayments = () => ["on", "true", "yes", "1"].includes(String(process.env.ONLINE_PAYMENTS || "").trim().toLowerCase());

export const ONLINE_OFF = msg("Online payment is not available yet. Buy your ticket from one of our agents");

const byName = (a: string, b: string) => a.localeCompare(b);

/**
 * The agents a buyer can go to for an event: active, assigned to it, and holding a merchant code to
 * record the payment on. Shown to anyone, so only what is needed to reach them: name, phone, where they
 * sit and the merchants they work with.
 */
export async function sellersFor(event: { _id: any; owner?: any }) {
  const agents = await userModel
    .find({
      role: "agent",
      status: { $nin: ["pending", "deactivated"] },
      "merchants.0": { $exists: true },
      $or: [{ events: event._id }, { allEvents: true, organiser: { $in: [null, event.owner ?? null] } }],
    })
    .select("firstName lastName phoneNumber pointOfSale merchants");
  const [places, merchants] = await Promise.all([
    pointOfSaleModel.find({ _id: { $in: agents.map((a: any) => a.pointOfSale).filter(Boolean) } }),
    merchantModel.find({ _id: { $in: agents.flatMap((a: any) => a.merchants || []) } }),
  ]);
  const placeOf = new Map(places.map((p) => [String(p._id), { name: p.name, address: p.address }]));
  const merchantName = new Map(merchants.map((m) => [String(m._id), m.name]));

  return agents
    .map((a: any) => ({
      name: [a.firstName, a.lastName].filter(Boolean).join(" "),
      phone: accountPhone(a),
      pointOfSale: placeOf.get(String(a.pointOfSale)) ?? null,
      merchants: (a.merchants || []).map((id: unknown) => merchantName.get(String(id))).filter(Boolean).sort(byName) as string[],
    }))
    // Someone who can neither be called nor visited, or whose merchants are gone, is no help to a buyer.
    .filter((s) => (s.phone || s.pointOfSale) && s.merchants.length)
    // Those who can be called come first.
    .sort((a, b) => Number(!a.phone) - Number(!b.phone) || byName(a.pointOfSale?.name ?? "", b.pointOfSale?.name ?? "") || byName(a.name, b.name));
}
