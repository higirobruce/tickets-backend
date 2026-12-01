import { userModel } from "../models/users";
import { eventModel } from "../models/events";
import { isObjectId } from "./slugs";

/** Gate staff and agents work only on the events they are assigned to. */
export const TEAM_ROLES = ["staff", "agent"];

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
