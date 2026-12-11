import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { eventModel } from "../models/events";
import { userModel } from "../models/users";
import { isObjectId } from "./slugs";
import { msg, tr } from "./i18n";

/**
 * Whose points of sale and merchant codes these are. Each belongs to one organiser and sells only that
 * organiser's events; the ones made before that have no organiser, and stay the platform's, shown on every event,
 * until an admin assigns them.
 */

export const MIXED_OWNERS = msg("A point of sale and merchant codes of different organisers cannot be mixed");
export const NOT_YOUR_OWN = msg("Choose from your own points of sale and merchant codes");

/** The id of an active-or-not organiser account, or null when `value` is not one. */
export async function organiserId(value: unknown): Promise<string | null> {
  const id = String(value ?? "");
  if (!isObjectId(id)) return null;
  return (await userModel.exists({ _id: id, role: "organiser" })) ? id : null;
}

const ownerOfRecord = (doc: { organiser?: unknown } | null | undefined) => (doc?.organiser ? String(doc.organiser) : null);

/** Who owns the records an agent uses: one organiser, none, or a mix. */
export async function ownersOfDesk(pointOfSale: string, merchants: string[], change?: { id: string; owner: string }) {
  const [point, codes] = await Promise.all([pointOfSaleModel.findById(pointOfSale), merchantModel.find({ _id: { $in: merchants } })]);
  const owners = new Set<string>();
  for (const doc of [point, ...codes] as any[]) {
    const owner = change && String(doc?._id) === change.id ? change.owner : ownerOfRecord(doc);
    if (owner) owners.add(owner);
  }
  return [...owners];
}

/**
 * An agent's point of sale and merchant codes as sent, and the organiser they then belong to, or why they cannot
 * be used. An organiser (`own`) uses only their own records. The platform may use anyone's, as long as they are
 * one organiser's, and then the agent becomes that organiser's. It may also name the organiser, even to move an agent
 * from one to another, as long as the records are that organiser's or nobody's.
 */
export async function agentAssignment(body: any, own?: string, agentOrganiser?: string | null): Promise<{ error: string } | { pointOfSale: string; merchants: string[]; organiser?: string }> {
  const pointOfSale = String(body?.pointOfSale ?? "");
  const point: any = isObjectId(pointOfSale) ? await pointOfSaleModel.findById(pointOfSale) : null;
  if (!point || (own && ownerOfRecord(point) !== own)) return { error: tr("Choose the agent's point of sale") };
  const merchants = Array.isArray(body?.merchants) ? [...new Set<string>(body.merchants.map(String))] : [];
  const found = merchants.every(isObjectId) ? await merchantModel.find({ _id: { $in: merchants } }) : [];
  if (!merchants.length || found.length !== merchants.length) return { error: tr("Choose at least one merchant code") };
  if (own && found.some((m: any) => ownerOfRecord(m) !== own)) return { error: tr(NOT_YOUR_OWN) };
  if (own) return { pointOfSale, merchants, organiser: own };

  const owners = await ownersOfDesk(pointOfSale, merchants);
  if (owners.length > 1) return { error: tr(MIXED_OWNERS) };
  const asked = body?.organiser ? await organiserId(body.organiser) : null;
  if (body?.organiser && !asked) return { error: tr("Choose an organiser from the list") };
  if (asked && owners.length && owners[0] !== asked) return { error: tr(MIXED_OWNERS) };
  // An agent already working for an organiser keeps them, unless the platform moves them, and cannot use
  // another organiser's records.
  const moving = Boolean(asked && agentOrganiser && asked !== agentOrganiser);
  if (agentOrganiser && !moving && owners.length && owners[0] !== agentOrganiser) return { error: tr(MIXED_OWNERS) };
  const organiser = owners[0] ?? asked ?? agentOrganiser ?? undefined;
  return { pointOfSale, merchants, ...(organiser && { organiser }) };
}

/**
 * A point of sale or merchant code is given to an organiser. The agents who use it become that organiser's, with
 * only that organiser's events; an agent of another organiser, or one whose other records belong to someone else,
 * stops it. Returns why, or null once it is done (or `apply` is false and it can be).
 */
export async function giveToOrganiser(kind: "pointOfSale" | "merchants", id: string, owner: string, apply: boolean): Promise<string | null> {
  const agents: any[] = await userModel.find({ role: "agent", [kind]: id }).select("organiser pointOfSale merchants events allEvents");
  let other = 0;
  let mixed = 0;
  for (const agent of agents) {
    if (agent.organiser && String(agent.organiser) !== owner) { other++; continue; }
    const owners = await ownersOfDesk(String(agent.pointOfSale), (agent.merchants || []).map(String), { id, owner });
    if (owners.length > 1) mixed++;
  }
  if (other) return tr("{count} agent(s) of another organiser work with it. Move them first", { count: other });
  if (mixed) return tr("{count} agent(s) also use records of another organiser. Move them first", { count: mixed });
  if (!apply) return null;
  const events = await eventModel.find({ owner }).distinct("_id");
  for (const agent of agents) {
    const keep = (agent.events || []).filter((e: any) => events.some((o: any) => String(o) === String(e)));
    await userModel.updateOne({ _id: agent._id }, { $set: { organiser: owner, events: keep } });
  }
  return null;
}

/** Who moves to `owner` when this record is given to them, and how many of their events from other organisers they lose. */
export async function handoverPreview(kind: "pointOfSale" | "merchants", id: string, owner: string) {
  const agents: any[] = await userModel.find({ role: "agent", [kind]: id, organiser: { $ne: owner } }).select("firstName lastName email events allEvents");
  const events = (await eventModel.find({ owner }).distinct("_id")).map(String);
  return agents.map((agent) => ({
    _id: agent._id,
    name: [agent.firstName, agent.lastName].filter(Boolean).join(" ") || agent.email,
    dropped: (agent.events || []).filter((e: any) => !events.includes(String(e))).length,
  }));
}

/** The merchant codes buyers may pay to for an event of `owner`: that organiser's own, and the platform's. */
export const merchantsFor = (owner: unknown) => ({ organiser: { $in: [null, owner ? String(owner) : null] } });
