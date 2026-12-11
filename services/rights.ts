/**
 * What a platform user can be given. They start with nothing: every request they make names the rights
 * that open it, and one that names none is for full admins only.
 */
export const RIGHTS = [
  "organisers.view",
  "organisers.manage",
  "events.view",
  "events.manage",
  "attendees.view",
  "attendees.manage",
  "payments.view",
  "payments.manage",
  "team.view",
  "team.manage",
  "merchants.view",
  "merchants.manage",
  /** Money totals and the amounts buyers paid. */
  "revenue",
  "complimentary",
  "messages",
  /** Confirming merchant code payments, which issues tickets. */
  "desk",
  "scan",
] as const;

export type Right = (typeof RIGHTS)[number];

/** What a right is no use without, and so brings with it. */
const NEEDS: Partial<Record<Right, Right[]>> = {
  "organisers.manage": ["organisers.view"],
  "events.manage": ["events.view"],
  "attendees.view": ["events.view"],
  "attendees.manage": ["attendees.view"],
  "payments.manage": ["payments.view"],
  "team.manage": ["team.view"],
  "merchants.manage": ["merchants.view"],
  complimentary: ["attendees.view"],
  messages: ["events.view"],
};

/**
 * What an organiser can give their own people: about their own events only, and their own points of sale and
 * merchant codes. Organisers and the merchant desk are the platform's.
 */
export const MEMBER_RIGHTS: readonly Right[] = [
  "events.view",
  "events.manage",
  "attendees.view",
  "attendees.manage",
  "team.view",
  "team.manage",
  "merchants.view",
  "merchants.manage",
  "revenue",
  "complimentary",
  "messages",
  "scan",
];

/** The rights as sent, with what they need, in their usual order. Null when the list holds anything else than `allowed`. */
export function normaliseRights(value: unknown, allowed: readonly Right[] = RIGHTS): Right[] | null {
  if (!Array.isArray(value) || !value.every((r) => (allowed as readonly unknown[]).includes(r))) return null;
  const all = new Set<Right>();
  const add = (right: Right) => {
    if (all.has(right)) return;
    all.add(right);
    NEEDS[right]?.forEach(add);
  };
  (value as Right[]).forEach(add);
  return RIGHTS.filter((r) => all.has(r));
}

/** What a member of an organiser's team holds: only what an organiser can give, whatever is stored. */
export const memberRights = (rights: unknown): Right[] =>
  RIGHTS.filter((r) => MEMBER_RIGHTS.includes(r) && Array.isArray(rights) && rights.includes(r));

type Holder = { role?: string; rights?: string[] } | undefined;

/** Full admins hold every right, platform users the ones they were given, everyone else none. */
export function can(user: Holder, right: Right) {
  if (user?.role === "admin") return true;
  return user?.role === "platform" && Boolean(user.rights?.includes(right));
}

export const canAny = (user: Holder, ...rights: Right[]) => rights.some((right) => can(user, right));

/** An organiser's team member holding `right`, for their organiser's events. Never for anything platform-wide: that is `can`. */
export const holds = (user: Holder, right: Right) => user?.role === "member" && Boolean(user.rights?.includes(right));

export const holdsAny = (user: Holder, ...rights: Right[]) => rights.some((right) => holds(user, right));
