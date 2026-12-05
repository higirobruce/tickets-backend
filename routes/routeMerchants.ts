import { Router, Request, Response } from "express";
import { allow, ensureUserAuthorized } from "../middleware/auth";
import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { paymentModel, PaymentStatuses } from "../models/payments";
import { userModel } from "../models/users";
import { isObjectId } from "../services/slugs";
import { msg, tr } from "../services/i18n";

/** Merchant codes and points of sale, which admins keep. */
const router = Router();
// Whoever sets up agents picks from these lists, so seeing the team is enough to read them.
const read = [ensureUserAuthorized, allow(["merchants.view", "team.view"])];
const manage = [ensureUserAuthorized, allow(["merchants.manage"])];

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

for (const kind of KINDS) {
  const view = (doc: any, agents = 0) => {
    const { __v, createdAt, updatedAt, ...rest } = doc.toObject();
    return { ...rest, agents };
  };
  const missing = (res: Response) => res.status(404).send({ errorMessage: tr(kind.missing) });

  async function save(req: Request, res: Response, id?: string) {
    const input = kind.read(req.body);
    if ("error" in input) return res.status(400).send({ errorMessage: input.error });
    try {
      const doc = id ? await kind.model.findByIdAndUpdate(id, { $set: input.set }, { returnDocument: "after" }) : await kind.model.create(input.set);
      if (!doc) return missing(res);
      res.status(id ? 200 : 201).send(view(doc, (await agentCounts(kind.assigned)).get(String(doc._id))));
    } catch (err: any) {
      if (err?.code === 11000) return res.status(409).send({ errorMessage: kind.duplicate && tr(kind.duplicate) });
      throw err;
    }
  }

  router.get(kind.path, ...read, async (req, res) => {
    const [docs, agents] = await Promise.all([kind.model.find().sort({ name: 1, _id: 1 }), agentCounts(kind.assigned)]);
    res.send(docs.map((d: any) => view(d, agents.get(String(d._id)))));
  });
  router.post(kind.path, ...manage, (req, res) => save(req, res));
  router.put(`${kind.path}/:id`, ...manage, (req, res) => (isObjectId(String(req.params.id)) ? save(req, res, String(req.params.id)) : missing(res)));
  router.delete(`${kind.path}/:id`, ...manage, async (req, res) => {
    const id = String(req.params.id);
    if (!isObjectId(id) || !(await kind.model.exists({ _id: id }))) return missing(res);
    const reason = await kind.inUse(id);
    if (reason) return res.status(409).send({ errorMessage: reason });
    await kind.model.deleteOne({ _id: id });
    // A removed code is taken from its agents; payments keep their own record of it.
    if (kind.assigned === "merchants") await userModel.updateMany({ merchants: id }, { $pull: { merchants: id } });
    res.send({ removed: true });
  });
}

export default router;
