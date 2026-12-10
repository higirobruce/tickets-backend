import type { AuthUser } from "../middleware/auth";
import { can, holds } from "./rights";

/** Whether this person holds `right`, where platform users and organiser's members hold only what they were given. */
const given = (user: AuthUser, right: "revenue" | "attendees.view") =>
  user.role === "platform" ? can(user, right) : user.role === "member" ? holds(user, right) : true;

/** Money totals and paid amounts are for organisers (their own), full admins and holders of "revenue". */
export const showsMoney = (user: AuthUser) => given(user, "revenue");

const showsPeople = (user: AuthUser) => given(user, "attendees.view");

/** A ticket as listed, without what was paid for it. */
export function withoutAmounts(ticket: any) {
  const plain = typeof ticket?.toObject === "function" ? ticket.toObject() : { ...ticket };
  if (plain.payment) plain.payment = { ...plain.payment, amount: undefined };
  if (plain.momoPayload) plain.momoPayload = { ...plain.momoPayload, amount: undefined };
  return plain;
}

/**
 * An event's figures as this person may see them. Money that is not theirs to see is left out altogether,
 * so that a screen cannot mistake it for nothing sold.
 */
export function dashboardFor(user: AuthUser, figures: { totals: any; byPackage: any[]; recent: any[] }) {
  const money = showsMoney(user);
  const { revenue, ...totals } = figures.totals;
  return {
    totals: money ? figures.totals : totals,
    byPackage: money ? figures.byPackage : figures.byPackage.map(({ revenue: _, ...row }) => row),
    recent: !showsPeople(user) ? [] : money ? figures.recent : figures.recent.map(withoutAmounts),
  };
}
