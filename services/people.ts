import { Request, Response } from "express";
import crypto from "crypto";
import mongoose from "mongoose";
import { publicUser } from "../middleware/auth";
import { userModel } from "../models/users";
import { statusOf, textOf } from "./accounts";
import { emailInvite, validEmail } from "./email";
import { RIGHTS, Right, normaliseRights } from "./rights";
import { webUrl } from "./tickets";
import { msg, requestLanguage, tr } from "./i18n";

/**
 * What platform users and an organiser's members have in common: someone is added with a name, an email and
 * rights, is emailed a link to choose their own password, and every change to their rights is recorded.
 */
export const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
export const NOT_FOUND = msg("User not found");
export const NO_EMAIL = msg("Email is not set up on this server, so the invitation cannot be sent");
const CHOOSE_RIGHTS = msg("Choose at least one right");
const TAKEN = msg("An account with this email already exists");

const nameOf = (account: any) => [account?.firstName, account?.lastName].filter(Boolean).join(" ") || account?.email;

/** As listed: the account, its rights, and who last decided them. */
function view(user: any, people: Map<string, any>) {
  const last = user.accessHistory?.at(-1);
  return {
    ...publicUser(user),
    status: statusOf(user),
    rights: user.rights ?? [],
    invitePending: Boolean(user.invitePending),
    changed: last ? { at: last.at, by: nameOf(people.get(String(last.by))) } : undefined,
  };
}

export async function views(users: any[]) {
  const ids = users.map((u) => u.accessHistory?.at(-1)?.by).filter(Boolean);
  const people = await userModel.find({ _id: { $in: ids } }).select("firstName lastName email");
  const byId = new Map(people.map((p: any) => [String(p._id), p]));
  return users.map((u) => view(u, byId));
}

/** A fresh link to choose a password, which replaces any sent before. */
export async function invite(user: any) {
  const token = crypto.randomBytes(32).toString("hex");
  user.reset = { hash: crypto.createHash("sha256").update(token).digest("hex"), expires: new Date(Date.now() + INVITE_TTL_MS) };
  user.invitePending = true;
  await user.save();
  return emailInvite(user.email, `${webUrl()}/reset?token=${token}&invite=1`, requestLanguage());
}

/** The name, email and rights as sent, or why they cannot be used. `allowed` is what the person adding them may give. */
export function readPerson(body: any, allowed: readonly Right[] = RIGHTS): { error: string } | { firstName: string; lastName: string; email: string; rights: Right[] } {
  const firstName = textOf(body?.firstName);
  const lastName = textOf(body?.lastName ?? "");
  if (firstName === null || lastName === null) return { error: msg("Names can be up to 100 characters") };
  if (!firstName) return { error: msg("Enter the first name") };
  const email = validEmail(body?.email);
  if (!email) return { error: msg("Enter a valid email address") };
  const rights = normaliseRights(body?.rights, allowed);
  if (!rights?.length) return { error: CHOOSE_RIGHTS };
  return { firstName, lastName, email, rights };
}

export const granted = (req: Request, rights: Right[]) => ({ rights, by: new mongoose.Types.ObjectId(req.user!._id), at: new Date() });

export const duplicate = (err: any, res: Response) => {
  if (err?.code !== 11000) throw err;
  res.status(409).send({ errorMessage: tr(TAKEN) });
};
