import { Router, Request, Response, NextFunction } from "express";
import {
  countUsers,
  getAllUsers,
  getUser,
  getUserById,
  saveUser,
} from "../controllers/controllerUsers";
import { generateSalt, hashPassword } from "../services/users";
import { userModel } from "../models/users";
import mongoose from "mongoose";
import crypto from "crypto";
import { validPassword } from "../services/users";
import { emailAdminsNewSignup, emailConfigured, emailPasswordChanged, emailPasswordReset, emailSignupReceived, validEmail } from "../services/email";
import sendMessage from "../services/sms";
import { webUrl } from "../services/tickets";
import { AccountStatus, BLOCKED_MESSAGES, accountPhone, blockedReason, statusOf, textOf } from "../services/accounts";
import { TEAM_ROLES, assignableEvents, mayManage, teamRolesOf } from "../services/team";
import { eventModel } from "../models/events";
import { ownerOf } from "../services/access";
import { agentAssignment } from "../services/salesOwners";
import { readNewPassword, setPasswordFor } from "../services/passwords";
import { inboxTaken, isThrowaway } from "../services/signups";
import { captchaPassed } from "../services/captcha";

const RESET_TTL_MS = 60 * 60 * 1000;
const CODE_TTL_MS = 15 * 60 * 1000;
const sha = (value: string) => crypto.createHash("sha256").update(value).digest("hex");

async function applyNewPassword(user: any, password: string) {
  const salt = generateSalt();
  user.salt = salt;
  user.password = hashPassword(password, salt);
  user.reset = undefined;
  user.invitePending = undefined;
  await user.save();
}
import {
  allow,
  allowOwn,
  ensureUserAuthorized,
  publicUser,
  requireRole,
  signToken,
  ROLES,
} from "../middleware/auth";
import { failureText, msg, requestLanguage, tr } from "../services/i18n";

let router = Router();

const DUPLICATE_KEY = 11000;

/** The very first account bootstraps the platform as admin; after that only an admin may add accounts. */
async function allowFirstUserOrAdmin(req: Request, res: Response, next: NextFunction) {
  if ((await countUsers()) === 0) return next();
  return ensureUserAuthorized(req, res, () => requireRole("admin")(req, res, next));
}

type AccountResult = { status: number; body: any };

async function createAccount(body: any, role: string, organiser?: string, status: AccountStatus = "active", events: string[] = [], allEvents = false, desk?: { pointOfSale: string; merchants: string[] }): Promise<AccountResult> {
  const { lastName, firstName, email, password, phoneNumber, organisation } = body || {};
  if (!email || !password || !firstName) {
    return { status: 400, body: { errorMessage: tr("firstName, email and password are required") } };
  }
  if (String(password).length < 6) {
    return { status: 400, body: { errorMessage: tr("Password must be at least 6 characters") } };
  }
  if (!validEmail(email)) return { status: 400, body: { errorMessage: tr("Enter a valid email address") } };
  try {
    const salt = generateSalt();
    const user = await saveUser({
      lastName,
      firstName,
      email: validEmail(email)!,
      language: role === "organiser" ? requestLanguage() : undefined, // only someone signing up for themselves
      salt,
      password: hashPassword(password, salt),
      phoneNumber,
      organisation,
      role,
      organiser,
      status,
      events: TEAM_ROLES.includes(role) ? events : undefined,
      allEvents: TEAM_ROLES.includes(role) && allEvents ? true : undefined,
      ...desk,
    });
    return { status: 201, body: user };
  } catch (err: any) {
    if (err?.code === DUPLICATE_KEY) {
      return { status: 409, body: { errorMessage: tr("An account with this email already exists") } };
    }
    return { status: 400, body: { errorMessage: failureText(err) } };
  }
}

router.get("/", ensureUserAuthorized, requireRole("admin"), async (req, res) => {
  res.send(await getAllUsers());
});

router.get("/me", ensureUserAuthorized, async (req, res) => {
  const user = await getUserById(req.user!._id);
  if (user) res.send(publicUser(user));
  else res.status(404).send({ errorMessage: tr("User not found") });
});

const CHOOSE_EVENTS = msg("Choose events from the list");
const AGENT_PHONE = msg("Enter the agent's phone number");
const isPhone = (value: any) => /^\d{1,4}$/.test(String(value?.countryCode ?? "")) && /^\d{6,12}$/.test(String(value?.phone ?? ""));
const ALL_EVENTS = msg("All events must be on or off");
/** "All events" as sent: absent means off. Null when it is something else. */
const allEventsOf = (value: unknown) => (value === undefined ? false : typeof value === "boolean" ? value : null);

const NEEDS_DESK = msg("To manage agents you also need the right to confirm merchant payments");
const NEEDS_SCAN = msg("To manage gate staff you also need the right to scan tickets");
const NEEDS_SALES = msg("To manage agents you also need the right to manage points of sale and merchants");

/** Answers 403 and returns false when the caller may not manage this kind of account. */
function mayManageKind(req: Request, res: Response, kind: string) {
  if (mayManage(req.user!, kind)) return true;
  res.status(403).send({ errorMessage: tr(kind === "agent" ? (req.user!.role === "member" ? NEEDS_SALES : NEEDS_DESK) : NEEDS_SCAN) });
  return false;
}

/** The team: an organiser's own gate staff, also for their members; for the platform every gate account and agent. */
router.get("/staff", ensureUserAuthorized, allowOwn(["team.view"], "organiser"), async (req, res) => {
  const owner = ownerOf(req.user!);
  const filter: Record<string, unknown> = !owner ? { role: { $in: TEAM_ROLES } } : { role: { $in: teamRolesOf(req.user!) }, organiser: owner };
  const members = await userModel.find(filter).select("-password -salt -reset -statusHistory").sort({ createdAt: 1 });
  const organisers = await userModel.find({ _id: { $in: members.map((m) => m.organiser).filter(Boolean) } }).select("organisation firstName");
  const names = new Map(organisers.map((o) => [String(o._id), o.organisation || o.firstName]));
  res.send(members.map((m) => ({ ...publicUser(m), status: statusOf(m), organiserName: m.organiser ? names.get(String(m.organiser)) : undefined })));
});

/**
 * Adds a gate account or an agent, assigned to the events given. An organiser's can be assigned to that
 * organiser's events only, and an organiser's agent works at their own point of sale with their own merchant codes.
 */
router.post("/staff", ensureUserAuthorized, allowOwn(["team.manage"], "organiser"), async (req, res) => {
  const owner = ownerOf(req.user!);
  const role = req.body?.role === "agent" ? "agent" : "staff";
  if (!mayManageKind(req, res, role)) return;
  // Buyers call agents, so each is added with a number.
  if (role === "agent" && !isPhone(req.body?.phoneNumber)) return res.status(400).send({ errorMessage: tr(AGENT_PHONE) });
  // An agent is created at a point of sale, with the merchant codes they handle; those say whose agent they are.
  let desk: { pointOfSale: string; merchants: string[] } | undefined;
  let organiser = owner ? owner : role === "staff" && req.body?.organiser ? String(req.body.organiser) : undefined;
  if (role === "agent") {
    const assignment = await agentAssignment(req.body, owner);
    if ("error" in assignment) return res.status(400).send({ errorMessage: assignment.error });
    const { organiser: boss, ...records } = assignment;
    desk = records;
    organiser = boss;
  }
  const events = await assignableEvents(req.body?.events ?? [], organiser);
  if (!events) return res.status(400).send({ errorMessage: tr(CHOOSE_EVENTS) });
  const all = allEventsOf(req.body?.allEvents);
  if (all === null) return res.status(400).send({ errorMessage: tr(ALL_EVENTS) });
  const result = await createAccount(req.body, role, organiser, "active", events, all, desk);
  res.status(result.status).send(result.status === 201 ? publicUser(result.body) : result.body);
});

/** The gate account or agent in :id among those the caller sees. */
async function teamMember(req: Request) {
  const id = String(req.params.id);
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const owner = ownerOf(req.user!);
  const filter: any = !owner ? { _id: id, role: { $in: TEAM_ROLES } } : { _id: id, role: { $in: teamRolesOf(req.user!) }, organiser: owner };
  return userModel.findOne(filter);
}

router.put("/staff/:id/events", ensureUserAuthorized, allowOwn(["team.manage"], "organiser"), async (req, res) => {
  const member = await teamMember(req);
  if (!member) return res.status(404).send({ errorMessage: tr("Staff account not found") });
  if (!mayManageKind(req, res, member.role!)) return;
  const set: Record<string, unknown> = {};
  if (req.body?.events !== undefined || req.body?.allEvents === undefined) {
    const events = await assignableEvents(req.body?.events, member.organiser ? String(member.organiser) : undefined);
    if (!events) return res.status(400).send({ errorMessage: tr(CHOOSE_EVENTS) });
    set.events = events;
  }
  if (req.body?.allEvents !== undefined) {
    if (typeof req.body.allEvents !== "boolean") return res.status(400).send({ errorMessage: tr(ALL_EVENTS) });
    set.allEvents = req.body.allEvents;
  }
  await userModel.updateOne({ _id: member._id }, { $set: set });
  const saved = await userModel.findById(member._id).select("events allEvents");
  res.send({ events: saved!.events ?? [], allEvents: Boolean(saved!.allEvents) });
});

/** Moves an agent to another point of sale, or changes their merchant codes or phone number. */
router.put("/staff/:id/desk", ensureUserAuthorized, allowOwn(["team.manage"], "organiser"), async (req, res) => {
  const member = await teamMember(req);
  if (!member || member.role !== "agent") return res.status(404).send({ errorMessage: tr("Agent not found") });
  if (!mayManageKind(req, res, "agent")) return;
  const { phoneNumber } = req.body || {};
  if (phoneNumber !== undefined && !isPhone(phoneNumber)) return res.status(400).send({ errorMessage: tr(AGENT_PHONE) });
  const assignment = await agentAssignment(req.body, ownerOf(req.user!), member.organiser ? String(member.organiser) : null);
  if ("error" in assignment) return res.status(400).send({ errorMessage: assignment.error });
  const { organiser, ...records } = assignment;
  const number = phoneNumber && { countryCode: String(phoneNumber.countryCode), phone: String(phoneNumber.phone) };
  const set: Record<string, unknown> = { ...records, ...(number && { phoneNumber: number }) };
  // An agent who now works for another organiser, or for one after none, keeps only that organiser's events.
  if (organiser && organiser !== String(member.organiser ?? "")) {
    const own = await eventModel.find({ owner: organiser }).distinct("_id");
    set.organiser = organiser;
    set.events = (member.events || []).filter((e: any) => own.some((o: any) => String(o) === String(e)));
  }
  await userModel.updateOne({ _id: member._id }, { $set: set });
  res.send({ ...records, ...(number && { phoneNumber: number }), ...(set.organiser ? { organiser, events: set.events } : {}) });
});

/** Corrects a team member's name or email. The email is also their username; the password is not touched. */
router.put("/staff/:id/profile", ensureUserAuthorized, allowOwn(["team.manage"], "organiser"), async (req, res) => {
  const member: any = await teamMember(req);
  if (!member) return res.status(404).send({ errorMessage: tr("Staff account not found") });
  if (!mayManageKind(req, res, member.role)) return;
  const { firstName, lastName, email } = req.body || {};
  const refuse = (errorMessage: string) => res.status(400).send({ errorMessage: tr(errorMessage) });

  for (const [field, value] of [["firstName", firstName], ["lastName", lastName]] as const) {
    if (value === undefined) continue;
    const text = textOf(value);
    if (text === null) return refuse(msg("Names can be up to 100 characters"));
    if (!text && field === "firstName") return refuse(msg("Enter the first name"));
    member[field] = text;
  }
  if (email !== undefined) {
    const next = validEmail(email);
    if (!next) return refuse(msg("Enter a valid email address"));
    if (next !== member.email) {
      member.email = next;
      member.reset = undefined; // a reset link or code sent for the old address must not still work
    }
  }
  try {
    await member.save();
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).send({ errorMessage: tr("An account with this email already exists") });
    throw err;
  }
  res.send({ ...publicUser(member), status: statusOf(member) });
});

/**
 * Gives someone a new password that the admin then passes on: chosen by them, or made by the server and
 * shown once, here. Their other logins end, and they are emailed that it changed, without the password.
 */
async function giveNewPassword(req: Request, res: Response, account: any) {
  const chosen = readNewPassword(req.body);
  if ("error" in chosen) return res.status(400).send({ errorMessage: tr(chosen.error) });
  await setPasswordFor(account, req.user!._id, chosen.password);
  void emailPasswordChanged(account.email, accountPhone(account), account.language);
  res.set("Cache-Control", "no-store");
  res.send(chosen.made ? { password: chosen.password } : { ok: true });
}

/** A team member's password, by whoever may manage that kind of account. */
router.post("/staff/:id/password", ensureUserAuthorized, allowOwn(["team.manage"], "organiser"), async (req, res) => {
  const member = await teamMember(req);
  if (!member) return res.status(404).send({ errorMessage: tr("Staff account not found") });
  if (!mayManageKind(req, res, member.role!)) return;
  await giveNewPassword(req, res, member);
});

/** An organiser's, a platform user's or an organiser's member's password: full admins only, and never another admin's. */
router.post("/:id/password", ensureUserAuthorized, requireRole("admin"), async (req, res) => {
  const id = String(req.params.id);
  const account = mongoose.Types.ObjectId.isValid(id) ? await userModel.findOne({ _id: id, role: { $in: ["organiser", "platform", "member"] } }) : null;
  if (!account) return res.status(404).send({ errorMessage: tr("User not found") });
  await giveNewPassword(req, res, account);
});

router.delete("/staff/:id", ensureUserAuthorized, allowOwn(["team.manage"], "organiser"), async (req, res) => {
  const member = await teamMember(req);
  if (!member) return res.status(404).send({ errorMessage: tr("Staff account not found") });
  if (!mayManageKind(req, res, member.role!)) return;
  await member.deleteOne();
  res.send({ removed: true });
});

router.get("/:id", ensureUserAuthorized, requireRole("admin"), async (req, res) => {
  const user = await getUserById(String(req.params.id));
  if (user) res.send(publicUser(user));
  else res.status(404).send({ errorMessage: tr("User not found") });
});

/**
 * Starts a password reset. Always answers 200 so the form cannot be used to probe for accounts.
 * Email gets a one-hour link; `via: "sms"` (or no email delivery) gets a 15-minute code on the account's phone.
 */
router.post("/forgot", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const user = email ? await userModel.findOne({ email }) : null;
  if (!user) return res.send({ ok: true });
  const phone = accountPhone(user);
  const preferSms = req.body?.via === "sms" || !emailConfigured();
  if (preferSms && phone) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    user.reset = { hash: sha(code), expires: new Date(Date.now() + CODE_TTL_MS) };
    await user.save();
    sendMessage(phone, tr("Your TikEventz code is {code}. It expires in 15 minutes.", { code }), "TIKEVENTZ");
    return res.send({ ok: true, via: "sms" });
  }
  if (emailConfigured()) {
    const token = crypto.randomBytes(32).toString("hex");
    user.reset = { hash: sha(token), expires: new Date(Date.now() + RESET_TTL_MS) };
    await user.save();
    await emailPasswordReset(user.email, `${webUrl()}/reset?token=${token}`, phone);
    return res.send({ ok: true, via: "email" });
  }
  res.send({ ok: true });
});

/** Completes a reset with the emailed token, or with the account email plus the SMS code. */
router.post("/reset", async (req, res) => {
  const { token, email, code, password } = req.body || {};
  if (!password || String(password).length < 6) {
    return res.status(400).send({ errorMessage: tr("Password must be at least 6 characters") });
  }
  const secret = token || code;
  if (!secret) return res.status(400).send({ errorMessage: tr("Reset token or code is required") });
  const filter: any = { "reset.hash": sha(String(secret)), "reset.expires": { $gt: new Date() } };
  if (!token) filter.email = String(email || "").trim().toLowerCase();
  const user = await userModel.findOne(filter);
  if (!user) return res.status(400).send({ errorMessage: tr("This reset link or code is invalid or has expired") });
  await applyNewPassword(user, String(password));
  const blocked = await blockedReason(user);
  if (blocked) return res.send({ loggedIn: false, message: tr("Your password has been changed. {why}", { why: tr(BLOCKED_MESSAGES[blocked]) }) });
  res.send({ token: signToken(user), user: publicUser(user) });
});

/** Change password while logged in. */
router.post("/password", ensureUserAuthorized, async (req, res) => {
  const { current, password } = req.body || {};
  if (!password || String(password).length < 6) {
    return res.status(400).send({ errorMessage: tr("New password must be at least 6 characters") });
  }
  const user = await userModel.findById(req.user!._id);
  if (!user || !validPassword(String(current || ""), user.password, user.salt)) {
    return res.status(401).send({ errorMessage: tr("Current password is wrong"), wrongPassword: true });
  }
  await applyNewPassword(user, String(password));
  res.send({ ok: true });
});

router.post("/login", async (req, res) => {
  const { username, password } = req.body || {};
  const user = await getUser(String(username || "").trim().toLowerCase(), password);
  if (!user) {
    return res.status(401).send({ errorMessage: tr("Invalid username or password") });
  }
  // Said only to someone who knows the password, so it tells strangers nothing.
  const blocked = await blockedReason(user);
  if (blocked) return res.status(403).send({ errorMessage: tr(BLOCKED_MESSAGES[blocked]) });
  const language = requestLanguage();
  if (language) await userModel.updateOne({ _id: user._id }, { $set: { language } });
  res.send({ token: signToken(user), user: publicUser(user) });
});

/** Self-service onboarding for event owners. The account waits for an admin to activate it. */
router.post("/register", async (req, res) => {
  const received = () => res.status(201).send({ loggedIn: false, message: tr(BLOCKED_MESSAGES.pending) });
  // The form has a field people never see. A script that fills it is told all went well, and nothing is made.
  if (req.body?.hp) {
    console.warn(`Sign-up ignored (hidden field filled) from ${req.ip}`);
    return received();
  }
  if (!(await captchaPassed(req.body?.captcha, req.ip))) {
    console.warn(`Sign-up refused (captcha not passed) from ${req.ip}`);
    return res.status(400).send({ errorMessage: tr("Please confirm that you are not a robot and try again"), captcha: true });
  }
  const email = validEmail(req.body?.email);
  if (email && isThrowaway(email)) return res.status(400).send({ errorMessage: tr("Use your own email address: temporary mailboxes are not accepted") });
  if (email && (await inboxTaken(email))) return res.status(409).send({ errorMessage: tr("An account with this email already exists") });
  const result = await createAccount(req.body, "organiser", undefined, "pending");
  if (result.status !== 201) return res.status(result.status).send(result.body);
  // Tell the organiser it arrived, and the admins that someone waits. Neither can fail the signup.
  const account: any = result.body;
  const phone = accountPhone(account);
  // Where it came from, for when a wave of false ones has to be traced.
  console.log(`Sign-up: ${account.email} from ${req.ip} "${String(req.get("user-agent") || "").slice(0, 200)}"`);
  void emailSignupReceived(account.email, account.organisation || "", phone, account.language);
  void emailAdminsNewSignup({ organisation: account.organisation, firstName: account.firstName, lastName: account.lastName, email: account.email, phone });
  received();
});

router.post("/", allowFirstUserOrAdmin, async (req, res) => {
  const first = (await countUsers()) === 0;
  const requested = req.body?.role;
  const role = first ? "admin" : (ROLES as string[]).includes(requested) ? requested : "staff";
  const result = await createAccount(req.body, role);
  res.status(result.status).send(result.status === 201 ? publicUser(result.body) : result.body);
});

export default router;
