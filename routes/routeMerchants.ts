import { Router, Request, Response, NextFunction } from "express";
import { allow, ensureUserAuthorized } from "../middleware/auth";
import { holdsAny, type Right } from "../services/rights";
import { ownerOf } from "../services/access";
import { giveToOrganiser, handoverPreview, organiserId } from "../services/salesOwners";
import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { userModel } from "../models/users";
import { isObjectId } from "../services/slugs";
import { msg, tr } from "../services/i18n";

/**
 * Merchant codes and points of sale. Admins keep all of them, each tied to an organiser; an organiser (and their
 * people holding the right) keeps their own.
 */
const NO_ORGANISER = msg("Choose the organiser it is for");

/** An organiser, or one of their people holding one of `rights`: for what is theirs alone. */
const ownersOnly = (...rights: Right[]) => (req: Request, res: Response, next: NextFunction) =>
  req.user && ownerOf(req.user) && (req.user.role === "organiser" || holdsAny(req.user, ...rights)) ? next() : res.status(403).send({ errorMessage: tr("You do not have access to this") });

/** Who each organiser is called, by id. */
async function organiserNames(ids: unknown[]) {
  const people = await userModel.find({ _id: { $in: ids.filter(Boolean) }, role: "organiser" }).select("organisation firstName lastName");
  return new Map(people.map((o: any) => [String(o._id), o.organisation || [o.firstName, o.lastName].filter(Boolean).join(" ")]));
}

/** A required line of text: trimmed, or null when it is blank, too long or not text. */
const line = (value: unknown, max = 100) => {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text && text.length <= max ? text : null;
};

/** How many agents each record is given to, by id. */
async function agentCounts(field: "merchants" | "pointOfSale") {
  const rows = await userModel.aggregate([
    { $match: { role: "agent", [field]: { $exists: true } } },
    { $unwind: `$${field}` },
    { $group: { _id: `$${field}`, n: { $sum: 1 } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.n]));
}

type Kind = {
  path: string;
  model: any;
  /** The 404's sentence. */
  missing: string;
  assigned: "merchants" | "pointOfSale";
  /** The record's fields as sent, or why they cannot be used. */
  read: (body: any) => { error: string } | { set: Record<string, string> };
  duplicate?: string;
  /** Why it cannot be removed now, if it cannot. */
  inUse: (id: string) => Promise<string | null>;
};

const KINDS: Kind[] = [
  {
    path: "/merchants",
    model: merchantModel,
    missing: msg("Merchant not found"),
    assigned: "merchants",
    read: (body) => {
      const code = typeof body?.code === "string" ? body.code.replace(/\s+/g, "") : "";
      if (!/^[A-Za-z0-9-]{3,30}$/.test(code)) return { error: tr("Enter the merchant code: 3 to 30 letters or digits") };
      const name = line(body?.name);
      return name ? { set: { code, name } } : { error: tr("Enter the merchant name") };
    },
    duplicate: msg("A merchant with this code already exists"),
    inUse: async (id) => {
      const waiting = await paymentModel.countDocuments({ "merchant._id": id, status: { $in: [PaymentStatuses.pending, PaymentStatuses.issuing] } });
      return waiting ? tr("{count} payment(s) to this code are waiting. Confirm or reject them first", { count: waiting }) : null;
    },
  },
  {
    path: "/points-of-sale",
    model: pointOfSaleModel,
    missing: msg("Point of sale not found"),
    assigned: "pointOfSale",
    read: (body) => {
      const name = line(body?.name);
      if (!name) return { error: tr("Enter the point of sale's name") };
      const address = line(body?.address, 200);
      return address ? { set: { name, address } } : { error: tr("Enter its address") };
    },
    inUse: async (id) => {
      const agents = await userModel.countDocuments({ role: "agent", pointOfSale: id });
      return agents ? tr("{count} agent(s) work there. Move them first", { count: agents }) : null;
    },
  },
];

/** The routes for the platform (`own` false, under /admin) or for one organiser's own records (`own` true, under /organiser). */
function build(own: boolean) {
  const router = Router();
  // Whoever sets up agents picks from these lists, so seeing the team is enough to read them.
  const read = own ? [ensureUserAuthorized, ownersOnly("merchants.view")] : [ensureUserAuthorized, allow(["merchants.view", "team.view"])];
  const manage = own ? [ensureUserAuthorized, ownersOnly("merchants.manage")] : [ensureUserAuthorized, allow(["merchants.manage"])];
  /** Whose records the caller sees: one organiser's, or everyone's. */
  const scope = (req: Request): Record<string, unknown> => (own ? { organiser: ownerOf(req.user!) } : {});

  for (const kind of KINDS) {
    const view = (doc: any, agents = 0, names?: Map<string, string>) => {
      const { __v, createdAt, updatedAt, ...rest } = doc.toObject();
      const owner = rest.organiser ? String(rest.organiser) : null;
      return { ...rest, organiser: rest.organiser ?? null, ...(!own && { organiserName: owner ? names?.get(owner) ?? null : null }), agents };
    };
    const missing = (res: Response) => res.status(404).send({ errorMessage: tr(kind.missing) });

    async function save(req: Request, res: Response, id?: string) {
      const input = kind.read(req.body);
      if ("error" in input) return res.status(400).send({ errorMessage: input.error });
      const set: Record<string, unknown> = { ...input.set };
      let give: string | null = null;
      if (own) {
        if (!id) set.organiser = ownerOf(req.user!);
      } else if (id) {
        // Left out (or blank), the organiser stays as it is: records from before organisers kept their own can be renamed first.
        if (req.body?.organiser) {
          give = await organiserId(req.body.organiser);
          if (!give) return res.status(400).send({ errorMessage: tr(NO_ORGANISER) });
        }
      } else {
        give = await organiserId(req.body?.organiser);
        if (!give) return res.status(400).send({ errorMessage: tr(NO_ORGANISER) });
        set.organiser = give;
      }
      try {
        if (id) {
          const found: any = await kind.model.findOne({ _id: id, ...scope(req) });
          if (!found) return missing(res);
          if (give && String(found.organiser ?? "") !== give) {
            const why = await giveToOrganiser(kind.assigned, id, give, false);
            if (why) return res.status(409).send({ errorMessage: why });
            set.organiser = give;
            // Asked what would change, not to change it.
            if (req.query.preview) return res.send({ agents: await handoverPreview(kind.assigned, id, give) });
          }
        }
        if (req.query.preview) return res.send({ agents: [] });
        const doc = id ? await kind.model.findOneAndUpdate({ _id: id, ...scope(req) }, { $set: set }, { returnDocument: "after" }) : await kind.model.create(set);
        if (!doc) return missing(res);
        if (id && give) await giveToOrganiser(kind.assigned, id, give, true);
        const names = await organiserNames([doc.organiser]);
        res.status(id ? 200 : 201).send(view(doc, (await agentCounts(kind.assigned)).get(String(doc._id)), names));
      } catch (err: any) {
        if (err?.code === 11000) return res.status(409).send({ errorMessage: kind.duplicate && tr(kind.duplicate) });
        throw err;
      }
    }

    router.get(kind.path, ...read, async (req, res) => {
      // The platform may look at one organiser's, or at the ones with no organiser yet.
      const wanted = String(req.query.organiser ?? "");
      const filter = own ? scope(req) : wanted === "none" ? { organiser: null } : isObjectId(wanted) ? { organiser: wanted } : {};
      const [docs, agents] = await Promise.all([kind.model.find(filter).sort({ name: 1, _id: 1 }), agentCounts(kind.assigned)]);
      const names = own ? undefined : await organiserNames(docs.map((d: any) => d.organiser));
      res.send(docs.map((d: any) => view(d, agents.get(String(d._id)), names)));
    });
    router.post(kind.path, ...manage, (req, res) => save(req, res));
    router.put(`${kind.path}/:id`, ...manage, (req, res) => (isObjectId(String(req.params.id)) ? save(req, res, String(req.params.id)) : missing(res)));
    router.delete(`${kind.path}/:id`, ...manage, async (req, res) => {
      const id = String(req.params.id);
      if (!isObjectId(id) || !(await kind.model.exists({ _id: id, ...scope(req) }))) return missing(res);
      const reason = await kind.inUse(id);
      if (reason) return res.status(409).send({ errorMessage: reason });
      await kind.model.deleteOne({ _id: id });
      // A removed code is taken from its agents; payments keep their own record of it.
      if (kind.assigned === "merchants") await userModel.updateMany({ merchants: id }, { $pull: { merchants: id } });
      res.send({ removed: true });
    });
  }
  return router;
}

/** An organiser's own, under /organiser. */
export const ownRouter = build(true);

export default build(false);
