import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { databaseId, publicId } from "../services/publicIds";
import { userModel } from "../models/users";
import { BLOCKED_MESSAGES, blockedReason } from "../services/accounts";
import { msg, tr } from "../services/i18n";
import { Right, canAny, holdsAny, memberRights } from "../services/rights";

/**
 * "admin" is a full admin. A "platform" user works for the platform too, with only the rights given. A "member"
 * works for one organiser, on that organiser's events, with only the rights the organiser gave.
 */
export type Role = "admin" | "platform" | "member" | "organiser" | "staff" | "agent";
export const ROLES: Role[] = ["admin", "platform", "member", "organiser", "staff", "agent"];

export interface AuthUser {
  _id: string;
  role: Role;
  /** A platform user's or a member's rights (services/rights). */
  rights?: string[];
  /** Set for gate staff and members, who belong to one organiser. */
  organiser?: string;
  /** The events gate staff and agents are assigned to. */
  events?: string[];
  allEvents?: boolean;
  /** Can look but not change: every request that is not a read is refused. */
  viewOnly?: boolean;
  /** The merchant codes an agent confirms payments for. */
  merchants?: string[];
  email?: string;
  firstName?: string;
  lastName?: string;
}

/** Accounts that predate roles are the operator's, so they stay admin. A role we do not know gets the least. */
export function roleOf(user: { role?: string | null }): Role {
  if (!user?.role) return "admin";
  return (ROLES as string[]).includes(user.role) ? (user.role as Role) : "staff";
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const DEV_SECRET = "dev-only-insecure-jwt-secret";
let warned = false;

export function jwtSecret(): string {
  const configured = process.env.JWT_SECRET || process.env.SALT;
  if (configured) return configured;
  if (process.env.NODE_ENV === "production") {
    throw new Error("JWT_SECRET must be set in production");
  }
  if (!warned) {
    console.warn("JWT_SECRET is not set; using an insecure development secret");
    warned = true;
  }
  return DEV_SECRET;
}

export function signToken(user: {
  _id: any;
  role?: string | null;
  organiser?: any;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
}) {
  return jwt.sign(
    {
      // Anyone holding a token can read it, so it carries stand-ins, not database ids.
      sub: publicId(user._id),
      role: roleOf(user),
      organiser: user.organiser ? publicId(user.organiser) : undefined,
      email: user.email ?? undefined,
      firstName: user.firstName ?? undefined,
      lastName: user.lastName ?? undefined,
    },
    jwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || "12h" }
  );
}

/** Strip credentials before a user document leaves the API. */
export function publicUser(user: any) {
  const plain = typeof user?.toObject === "function" ? user.toObject() : { ...user };
  delete plain.password;
  delete plain.salt;
  delete plain.reset;
  delete plain.otp;
  delete plain.passwordSet;
  delete plain.statusHistory;
  delete plain.accessHistory;
  plain.role = roleOf(plain);
  return plain;
}

const READS = new Set(["GET", "HEAD", "OPTIONS"]);
export const VIEW_ONLY_MESSAGE = msg("This account can only view. Ask the platform to give you full access.");

/**
 * Checks the login token, then reads the account itself, so deactivating, removing or changing an
 * account takes effect on its next request rather than when the token expires.
 */
export async function ensureUserAuthorized(
  req: Request,
  res: Response,
  next: NextFunction
) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) {
    return res.status(401).send({ errorMessage: tr("Unauthorized") });
  }
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, jwtSecret()) as jwt.JwtPayload;
  } catch (err) {
    return res
      .status(401)
      .send({ errorMessage: tr("Please send a valid access token in the header") });
  }
  // Logins made before stand-ins carry the id itself; they work until they expire.
  const id = databaseId(payload.sub) ?? String(payload.sub);
  const account: any = mongoose.isValidObjectId(id)
    ? await userModel.findById(id).select("role rights status organiser events allEvents merchants email firstName lastName passwordSet viewOnly").lean()
    : null;
  if (!account) return res.status(401).send({ errorMessage: tr("Please log in again") });
  const blocked = await blockedReason(account);
  if (blocked) return res.status(401).send({ errorMessage: tr(BLOCKED_MESSAGES[blocked]), accountBlocked: true });
  // A password someone else set ends every login made before it. The password a person chooses or changes themselves does not.
  const setAt = account.passwordSet?.at ? Math.floor(new Date(account.passwordSet.at).getTime() / 1000) : 0;
  if (setAt && payload.iat !== undefined && payload.iat < setAt) {
    return res.status(401).send({ errorMessage: tr("Your password was changed. Log in again with the new one."), accountBlocked: true });
  }
  // A view-only account may read and may change its own password; nothing else.
  if (account.viewOnly && !READS.has(req.method) && !(req.method === "POST" && req.baseUrl === "/users" && req.path === "/password")) {
    return res.status(403).send({ errorMessage: tr(VIEW_ONLY_MESSAGE) });
  }
  const role = roleOf(account);
  req.user = {
    _id: id,
    role,
    // A member holds no more than an organiser can give, whatever the database says.
    rights: role === "member" ? memberRights(account.rights) : (account.rights || []).map(String),
    organiser: account.organiser ? String(account.organiser) : undefined,
    events: (account.events || []).map(String),
    allEvents: Boolean(account.allEvents),
    merchants: (account.merchants || []).map(String),
    email: account.email,
    firstName: account.firstName,
    lastName: account.lastName,
    viewOnly: Boolean(account.viewOnly),
  };
  next();
}

/** Use after ensureUserAuthorized. */
export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.user && roles.includes(req.user.role)) return next();
    res.status(403).send({ errorMessage: tr("You do not have access to this") });
  };
}

/** Use after ensureUserAuthorized. Full admins, platform users holding one of `rights`, and the other roles named. */
export function allow(rights: Right[], ...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    if (user && (user.role === "admin" || roles.includes(user.role) || canAny(user, ...rights))) return next();
    res.status(403).send({ errorMessage: tr("You do not have access to this") });
  };
}

/**
 * As `allow`, and also an organiser's member holding one of `rights`. Only for requests the route then limits to
 * that organiser's own events and people: a member must never reach what is platform-wide.
 */
export function allowOwn(rights: Right[], ...roles: Role[]) {
  const platformWide = allow(rights, ...roles);
  return (req: Request, res: Response, next: NextFunction) =>
    holdsAny(req.user, ...rights) ? next() : platformWide(req, res, next);
}
