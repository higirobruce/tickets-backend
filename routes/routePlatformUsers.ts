import { Router, Request, Response } from "express";
import crypto from "crypto";
import mongoose from "mongoose";
import { ensureUserAuthorized, publicUser, requireRole } from "../middleware/auth";
import { userModel } from "../models/users";
import { statusOf, textOf } from "../services/accounts";
import { emailConfigured, emailInvite, validEmail } from "../services/email";
import { Right, normaliseRights } from "../services/rights";
import { generatePassword, generateSalt, hashPassword } from "../services/users";
import { webUrl } from "../services/tickets";
import { msg, requestLanguage, tr } from "../services/i18n";

/**
 * The platform's own people with limited rights. Only full admins reach these, so nobody can give
 * themselves, or anyone else, more than a full admin chose to.
 */
const router = Router();
router.use(ensureUserAuthorized, requireRole("admin"));

const INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const NOT_FOUND = msg("User not found");
const CHOOSE_RIGHTS = msg("Choose at least one right");
const TAKEN = msg("An account with this email already exists");
const NO_EMAIL = msg("Email is not set up on this server, so the invitation cannot be sent");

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

async function views(users: any[]) {
  const ids = users.map((u) => u.accessHistory?.at(-1)?.by).filter(Boolean);
  const people = await userModel.find({ _id: { $in: ids } }).select("firstName lastName email");
  const byId = new Map(people.map((p: any) => [String(p._id), p]));
  return users.map((u) => view(u, byId));
}

/** A fresh link to choose a password, which replaces any sent before. */
async function invite(user: any) {
  const token = crypto.randomBytes(32).toString("hex");
  user.reset = { hash: crypto.createHash("sha256").update(token).digest("hex"), expires: new Date(Date.now() + INVITE_TTL_MS) };
  user.invitePending = true;
  await user.save();
  return emailInvite(user.email, `${webUrl()}/reset?token=${token}&invite=1`, requestLanguage());
}

/** The name, email and rights as sent, or why they cannot be used. */
function read(body: any): { error: string } | { firstName: string; lastName: string; email: string; rights: Right[] } {
  const firstName = textOf(body?.firstName);
  const lastName = textOf(body?.lastName ?? "");
  if (firstName === null || lastName === null) return { error: msg("Names can be up to 100 characters") };
  if (!firstName) return { error: msg("Enter the first name") };
  const email = validEmail(body?.email);
  if (!email) return { error: msg("Enter a valid email address") };
  const rights = normaliseRights(body?.rights);
  if (!rights?.length) return { error: CHOOSE_RIGHTS };
  return { firstName, lastName, email, rights };
}

const granted = (req: Request, rights: Right[]) => ({ rights, by: new mongoose.Types.ObjectId(req.user!._id), at: new Date() });

async function load(req: Request, res: Response) {
  const id = String(req.params.id);
  const user: any = mongoose.isValidObjectId(id) ? await userModel.findOne({ _id: id, role: "platform" }) : null;
  if (!user) res.status(404).send({ errorMessage: tr(NOT_FOUND) });
  return user;
}

const duplicate = (err: any, res: Response) => {
  if (err?.code !== 11000) throw err;
  res.status(409).send({ errorMessage: tr(TAKEN) });
};

router.get("/", async (req, res) => {
  res.send(await views(await userModel.find({ role: "platform" }).sort({ createdAt: 1 })));
});

/** Adds someone and emails them a link to choose their own password; nobody else ever knows it. */
router.post("/", async (req, res) => {
  const input = read(req.body);
  if ("error" in input) return res.status(400).send({ errorMessage: tr(input.error) });
  if (!emailConfigured()) return res.status(409).send({ errorMessage: tr(NO_EMAIL) });
  const salt = generateSalt();
  let user: any;
  try {
    user = await userModel.create({
      ...input,
      role: "platform",
      status: "active",
      salt,
      password: hashPassword(generatePassword(), salt), // replaced when they choose their own
      accessHistory: [granted(req, input.rights)],
    });
  } catch (err) {
    return duplicate(err, res);
  }
  const sent = await invite(user);
  res.status(201).send({ ...(await views([user]))[0], sent });
});

router.put("/:id", async (req, res) => {
  const user = await load(req, res);
  if (!user) return;
  const input = read(req.body);
  if ("error" in input) return res.status(400).send({ errorMessage: tr(input.error) });
  const newEmail = input.email !== user.email;
  const newRights = input.rights.join() !== (user.rights ?? []).join();
  user.firstName = input.firstName;
  user.lastName = input.lastName;
  user.email = input.email;
  if (newEmail) user.reset = undefined; // a link sent to the old address must not still work
  if (newRights) {
    user.rights = input.rights;
    user.accessHistory.push(granted(req, input.rights));
  }
  try {
    await user.save();
  } catch (err) {
    return duplicate(err, res);
  }
  // Someone still waiting to start gets the link at the corrected address.
  if (newEmail && user.invitePending && emailConfigured()) await invite(user);
  res.send((await views([user]))[0]);
});

/** Sends the invitation again, while they have not chosen a password. */
router.post("/:id/invite", async (req, res) => {
  const user = await load(req, res);
  if (!user) return;
  if (!user.invitePending) return res.status(409).send({ errorMessage: tr("They have already chosen a password") });
  if (!emailConfigured()) return res.status(409).send({ errorMessage: tr(NO_EMAIL) });
  res.send({ sent: await invite(user) });
});

export default router;
