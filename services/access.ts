import mongoose from "mongoose";
import { AuthUser } from "../middleware/auth";
import { eventModel } from "../models/events";
import { Right, can, canAny } from "./rights";

/** Full admins work across every event, and so does a platform user holding one of the rights asked for. */
export function seesEveryEvent(user: AuthUser, ...rights: Right[]) {
  return user.role === "admin" || canAny(user, ...rights);
}

/** An organiser may do anything with their own events; a platform user needs the right for what they are doing. */
export function canManageEvent(user: AuthUser, event: { owner?: any } | null, right: Right) {
  if (!event) return false;
  if (can(user, right)) return true;
  return user.role === "organiser" && String(event.owner || "") === user._id;
}

/**
 * The events an account works on: an organiser's own; for gate staff and agents the ones assigned to
 * them, and for an organiser's staff only while those are still that organiser's. Staff and agents
 * with "all events" get every event, new ones included, or all of their organiser's.
 */
export async function workableEventIds(user: AuthUser) {
  let filter: Record<string, unknown>;
  if (user.role === "organiser") filter = { owner: user._id };
  else if (user.allEvents && (user.role === "staff" || user.role === "agent")) filter = user.organiser ? { owner: user.organiser } : {};
  else if (user.events?.length) filter = { _id: { $in: user.events }, ...(user.organiser ? { owner: user.organiser } : {}) };
  else return [];
  const events = await eventModel.find(filter).select("_id");
  return events.map((e) => e._id);
}

/**
 * Narrows a ticket query to what the user may see.
 * Returns null when the requested event is not theirs.
 */
export async function ticketScope(user: AuthUser, eventId?: string, ...rights: Right[]) {
  if (eventId && !mongoose.Types.ObjectId.isValid(eventId)) return null;
  if (seesEveryEvent(user, ...rights)) {
    return eventId ? { event: new mongoose.Types.ObjectId(eventId) } : {};
  }
  const owned = await workableEventIds(user);
  if (eventId) {
    return owned.some((id) => String(id) === eventId)
      ? { event: new mongoose.Types.ObjectId(eventId) }
      : null;
  }
  return { event: { $in: owned } };
}
