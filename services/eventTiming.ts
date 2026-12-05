import { tr } from "./i18n";

/**
 * An event's state follows its dates: upcoming until it starts, ongoing until it ends, then ended.
 * People only decide what dates cannot tell: that it is postponed or cancelled.
 */
export type EventState = "upcoming" | "ongoing" | "ended" | "postponed" | "cancelled";

/** How long an event saved without an end time is taken to last. */
export const DEFAULT_HOURS = 6;
const DEFAULT_LENGTH = DEFAULT_HOURS * 60 * 60 * 1000;

interface Timed {
  date?: Date | string | null;
  endDate?: Date | string | null;
  status?: string | null;
}

export function endOf(event: Timed): Date {
  if (event.endDate) return new Date(event.endDate);
  return new Date(new Date(event.date as any).getTime() + DEFAULT_LENGTH);
}

export function eventState(event: Timed, now = new Date()): EventState {
  // Anything else stored in `status` is from when it was picked by hand, and says nothing now.
  if (event.status === "cancelled") return "cancelled";
  if (event.status === "postponed") return "postponed";
  if (now >= endOf(event)) return "ended";
  return now >= new Date(event.date as any) ? "ongoing" : "upcoming";
}

/** Why tickets cannot be bought because of the event's state, or null when they can. */
export function closedReason(event: Timed) {
  const state = eventState(event);
  if (state === "ended") return tr("This event has ended");
  if (state === "cancelled") return tr("This event has been cancelled");
  if (state === "postponed") return tr("This event has been postponed. Tickets are not on sale until a new date is set");
  return null;
}

/** To the minute, which is all a person can type. */
const minute = (value: Date) => Math.floor(value.getTime() / 60000);
const asDate = (value: unknown) => (value === undefined || value === null || value === "" ? null : new Date(value as any));

/** Checks the dates of a new event; returns what is wrong, or null. A missing start is left to the model. */
export function newDatesProblem(fields: { date?: unknown; endDate?: unknown }) {
  const start = asDate(fields.date);
  const end = asDate(fields.endDate);
  if (!start) return null;
  if (isNaN(start.getTime()) || (end && isNaN(end.getTime()))) return tr("Check the event's dates");
  if (end && end <= start) return tr("The event must end after it starts");
  if (endOf({ date: start, endDate: end }) <= new Date()) return tr("This event would already be over. Check its dates");
  return null;
}

/**
 * What an edit does to an event's timing. Moving the start keeps the length unless a new end is
 * given, and saving a new date that is still to come lifts a postponement.
 */
export function dateChanges(event: Timed, incoming: { date?: unknown; endDate?: unknown }): { error?: string; set: Record<string, unknown> } {
  const oldStart = new Date(event.date as any);
  const start = asDate(incoming.date) ?? oldStart;
  let end = asDate(incoming.endDate);
  if (isNaN(start.getTime()) || (end && isNaN(end.getTime()))) return { error: tr("Check the event's dates"), set: {} };

  const moved = minute(start) !== minute(oldStart);
  const stretched = end !== null && minute(end) !== minute(endOf(event));
  if (!moved && !stretched) return { set: {} };

  const set: Record<string, unknown> = {};
  if (moved) set.date = start;
  if (!end && event.endDate) end = new Date(endOf(event).getTime() + (start.getTime() - oldStart.getTime()));
  if (end) {
    if (end <= start) return { error: tr("The event must end after it starts"), set: {} };
    set.endDate = end;
  }
  if (moved && event.status === "postponed" && endOf({ date: start, endDate: end }) > new Date()) set.status = "scheduled";
  return { set };
}
