import { userModel } from "../models/users";
import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { accountPhone } from "./accounts";
import { msg } from "./i18n";
import { merchantsFor } from "./salesOwners";

/**
 * Whether buyers may pay on the website. Off unless ONLINE_PAYMENTS says otherwise: tickets are then
 * bought from agents, who record each payment on their own desk.
 */
export const onlinePayments = () => ["on", "true", "yes", "1"].includes(String(process.env.ONLINE_PAYMENTS || "").trim().toLowerCase());

export const ONLINE_OFF = msg("Online payment is not available yet. Buy your ticket from one of our agents");

/** Names are often numbered ("2. Shop ..."), so 10 comes after 9. */
const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

interface Contact {
  phone: string | null;
  merchants: string[];
}

/**
 * Where a buyer can go for an event's tickets: the organiser's points of sale and the platform's, with how to reach the agents there who
 * can sell this event (active, assigned to it and holding a merchant code to record the payment on).
 * Shown to anyone, so no agent is named: only the place, phone numbers and merchant names.
 */
export async function sellingPoints(event: { _id: any; owner?: any }) {
  const [places, agents] = await Promise.all([
    // The organiser's own, and the platform's that no organiser has been given yet.
    pointOfSaleModel.find(merchantsFor(event.owner)),
    userModel
      .find({
        role: "agent",
        status: { $nin: ["pending", "deactivated"] },
        pointOfSale: { $ne: null },
        "merchants.0": { $exists: true },
        $or: [{ events: event._id }, { allEvents: true, organiser: { $in: [null, event.owner ?? null] } }],
      })
      .select("phoneNumber pointOfSale merchants"),
  ]);
  const merchants = await merchantModel.find({ _id: { $in: agents.flatMap((a: any) => a.merchants || []) } });
  const merchantName = new Map(merchants.map((m) => [String(m._id), m.name]));

  /** Per point of sale, the merchants behind each number. Agents without one share the entry with no phone. */
  const atPlace = new Map<string, Map<string | null, Set<string>>>();
  for (const agent of agents as any[]) {
    const names = (agent.merchants || []).map((id: unknown) => merchantName.get(String(id))).filter(Boolean) as string[];
    if (!names.length) continue;
    const key = String(agent.pointOfSale);
    const numbers = atPlace.get(key) ?? new Map<string | null, Set<string>>();
    const phone = accountPhone(agent) || null;
    numbers.set(phone, new Set([...(numbers.get(phone) ?? []), ...names]));
    atPlace.set(key, numbers);
  }

  /** Those that can be called come first, then those with merchants to pay, then the rest. */
  const rank = (contacts: Contact[]) => (contacts.some((c) => c.phone) ? 0 : contacts.length ? 1 : 2);
  return places
    .map((place) => ({
      name: place.name,
      address: place.address,
      contacts: [...(atPlace.get(String(place._id)) ?? [])]
        .map(([phone, names]): Contact => ({ phone, merchants: [...names].sort(byName) }))
        .sort((a, b) => Number(!a.phone) - Number(!b.phone) || byName(a.phone ?? "", b.phone ?? "")),
    }))
    .sort((a, b) => rank(a.contacts) - rank(b.contacts) || byName(a.name, b.name));
}
