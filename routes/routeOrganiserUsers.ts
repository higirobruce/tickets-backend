import { Router, Request, Response } from "express";
import mongoose from "mongoose";
import { ensureUserAuthorized, requireRole } from "../middleware/auth";
import { userModel } from "../models/users";
import { emailConfigured } from "../services/email";
import { NOT_FOUND, NO_EMAIL, duplicate, granted, invite, readPerson, views } from "../services/people";
import { MEMBER_RIGHTS } from "../services/rights";
import { generatePassword, generateSalt, hashPassword } from "../services/users";
import { tr } from "../services/i18n";

/**
 * An organiser's own people, who work on that organiser's events with the rights the organiser chose. Only
 * the organiser reaches these, so a member can never add another or give anyone more than they hold.
 */
const router = Router();
router.use(ensureUserAuthorized, requireRole("organiser"));

/** The member in :id among this organiser's own; anyone else's is not found. */
async function load(req: Request, res: Response) {
  const id = String(req.params.id);
  const user: any = mongoose.isValidObjectId(id) ? await userModel.findOne({ _id: id, role: "member", organiser: req.user!._id }) : null;
  if (!user) res.status(404).send({ errorMessage: tr(NOT_FOUND) });
  return user;
}

router.get("/", async (req, res) => {
  res.send(await views(await userModel.find({ role: "member", organiser: req.user!._id }).sort({ createdAt: 1 })));
});

/** Adds someone and emails them a link to choose their own password; nobody else ever knows it. */
router.post("/", async (req, res) => {
  const input = readPerson(req.body, MEMBER_RIGHTS);
  if ("error" in input) return res.status(400).send({ errorMessage: tr(input.error) });
  if (!emailConfigured()) return res.status(409).send({ errorMessage: tr(NO_EMAIL) });
  const salt = generateSalt();
  let user: any;
  try {
    user = await userModel.create({
      ...input,
      role: "member",
      organiser: req.user!._id,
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
  const input = readPerson(req.body, MEMBER_RIGHTS);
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

/** Stops a member from logging in, or lets them back. Their login ends on their next request. */
router.put("/:id/status", async (req, res) => {
  const user = await load(req, res);
  if (!user) return;
  const status = req.body?.status;
  if (status !== "active" && status !== "deactivated") return res.status(400).send({ errorMessage: tr("Status must be active or deactivated") });
  if ((user.status ?? "active") !== status) {
    user.status = status;
    user.statusHistory.push({ status, by: new mongoose.Types.ObjectId(req.user!._id), at: new Date() });
    await user.save();
  }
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

router.delete("/:id", async (req, res) => {
  const user = await load(req, res);
  if (!user) return;
  await user.deleteOne();
  res.send({ removed: true });
});

export default router;
