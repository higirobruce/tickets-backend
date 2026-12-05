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

/** The rights as sent, with what they need, in their usual order. Null when the list holds anything else. */
export function normaliseRights(value: unknown): Right[] | null {
  if (!Array.isArray(value) || !value.every((r) => (RIGHTS as readonly unknown[]).includes(r))) return null;
  const all = new Set<Right>();
  const add = (right: Right) => {
    if (all.has(right)) return;
    all.add(right);
    NEEDS[right]?.forEach(add);
  };
  (value as Right[]).forEach(add);
  return RIGHTS.filter((r) => all.has(r));
}

type Holder = { role?: string; rights?: string[] } | undefined;

/** Full admins hold every right, platform users the ones they were given, everyone else none. */
export function can(user: Holder, right: Right) {
  if (user?.role === "admin") return true;
  return user?.role === "platform" && Boolean(user.rights?.includes(right));
}

export const canAny = (user: Holder, ...rights: Right[]) => rights.some((right) => can(user, right));
