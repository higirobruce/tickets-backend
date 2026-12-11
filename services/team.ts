import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { isObjectId } from "./slugs";
import { can, holds } from "./rights";

/** Gate staff and agents work only on the events they are assigned to. */
export const TEAM_ROLES = ["staff", "agent"];

/**
 * Whether this person may add, change or remove a gate account or an agent. Whoever does can choose its
 * password, so a platform user needs, besides the team, the right to what that account does.
 */
export function mayManage(user: { role: string; rights?: string[] }, kind: string) {
  // An organiser's member adds gate staff with the scanning right, and agents with the right to manage the organiser's points of sale and merchant codes.
  if (user.role === "member") return holds(user, "team.manage") && holds(user, kind === "agent" ? "merchants.manage" : "scan");
  if (user.role !== "platform") return true; // admins, and organisers with their own gate staff
  return can(user, "team.manage") && can(user, kind === "agent" ? "desk" : "scan");
}

/** The kinds of account an organiser, or one of their people, sees on their team: agents only with the right to their sales points. */
export const teamRolesOf = (user: { role: string; rights?: string[] }) => (user.role === "member" && !holds(user, "merchants.view") ? ["staff"] : TEAM_ROLES);

/**
 * The event ids in `ids` when every one exists, and belongs to `owner` when one is given.
 * Null when the list holds anything else.
 */
export async function assignableEvents(ids: unknown, owner?: string): Promise<string[] | null> {
  if (!Array.isArray(ids)) return null;
  const unique = [...new Set(ids.map(String))];
  if (!unique.every(isObjectId)) return null;
  if (!unique.length) return [];
  const found = await eventModel.countDocuments({ _id: { $in: unique }, ...(owner ? { owner } : {}) });
  return found === unique.length ? unique : null;
}

/**
 * Gate staff made before assignments existed keep the events they could work on that day, so no gate
 * stops working; events made afterwards have to be assigned. Safe to run at every start.
 */
export async function assignExistingStaff() {
  const unassigned = await userModel.collection.find({ role: "staff", events: { $exists: false } }).toArray();
  for (const member of unassigned) {
    let filter: Record<string, unknown> = {};
    let change: Record<string, unknown> = {};
    if (member.organiser) {
      filter = { owner: member.organiser };
      // Staff an admin added used to be filed under that admin: they are the platform's own.
      const boss: any = await userModel.collection.findOne({ _id: member.organiser });
      if (boss && (!boss.role || boss.role === "admin")) change = { $unset: { organiser: "" } };
    }
    const events = await eventModel.find(filter).distinct("_id");
    await userModel.collection.updateOne({ _id: member._id, events: { $exists: false } }, { $set: { events }, ...change });
  }
  return unassigned.length;
}
