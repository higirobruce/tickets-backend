import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import PDFDocument from "pdfkit";
import sharp from "sharp";
import sendMessage from "../services/sms";
import { api, registerAndLogin, registerOrganiser, eventBody, seedDesk, openGates } from "./helpers";
import { mailbox } from "./mailbox";
import { userModel } from "../models/users";
import { paymentModel } from "../models/payments";
import { resetProviders } from "../services/providers/registry";
import { drainOutbox } from "../services/outbox";

vi.mock("../services/sms", () => ({ default: vi.fn() }));
const smsMock = sendMessage as unknown as ReturnType<typeof vi.fn>;
const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
const FR = { "X-Language": "fr" };
const env = { ...process.env };
const mail = mailbox();

/** French is typed with spaces here; the server keeps the punctuation from starting a line, and curls apostrophes. */
const plain = (text: string) => String(text).replace(/[\u00a0\u202f]/g, " ").replace(/\u2019/g, "'");

beforeAll(() => {
  process.env.PAYMENTS_MODE = "mock";
  process.env.PAYMENT_PROVIDERS = "mock,merchant";
  resetProviders();
  mail.on();
});
afterAll(() => { mail.off(); process.env = { ...env }; resetProviders(); });
beforeEach(() => { smsMock.mockReset(); mail.reset(); });

/** Every piece of text drawn into the PDFs made while `run` works. */
async function drawn(run: () => Promise<unknown>) {
  const spy = vi.spyOn(PDFDocument.prototype as any, "text");
  try {
    await run();
    return spy.mock.calls.map((call) => plain(String(call[0])));
  } finally {
    spy.mockRestore();
  }
}

const bytes = (req: any) =>
  req.buffer(true).parse((res: any, done: any) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => done(null, Buffer.concat(chunks)));
  });

async function world() {
  const admin = await registerAndLogin("admin@example.com");
  const owner = await registerOrganiser("owner@example.com");
  const { body: event } = await api().post("/events").set(bearer(owner.token)).send(eventBody({ title: "Buja Fest", packages: [{ title: "VIP", price: 5000, currency: "BIF" }] }));
  const buy = (headers: any = {}, body: any = {}) =>
    api().post("/payments/start").set(headers).send({ provider: "mock", eventId: event._id, packageId: event.packages[0]._id, quantity: 1, phone: "79123456", buyer: { email: "buyer@example.com" }, ...body });
  await drainOutbox();
  mail.reset();
  smsMock.mockReset();
  return { admin, owner, event, buy };
}

describe("the language of an answer", () => {
  it("is English unless French is asked for", async () => {
    const wrong = { username: "nobody@example.com", password: "nope-nope" };
    const english = "Invalid username or password";
    expect((await api().post("/users/login").send(wrong)).body.errorMessage).toBe(english);
    expect((await api().post("/users/login").set("X-Language", "en").send(wrong)).body.errorMessage).toBe(english);
    expect((await api().post("/users/login").set("X-Language", "de").send(wrong)).body.errorMessage).toBe(english);
    expect(plain((await api().post("/users/login").set(FR).send(wrong)).body.errorMessage)).toBe("Adresse e-mail ou mot de passe incorrect");
  });

  it("covers a missing page, a missing login and a body that cannot be read", async () => {
    expect((await api().get("/nowhere").set(FR)).body.errorMessage).toBe("Introuvable");
    expect(plain((await api().get("/users/me").set(FR)).body.errorMessage)).toBe("Accès non autorisé");
    const broken = await api().post("/users/login").set(FR).set("Content-Type", "application/json").send("{oops");
    expect(plain(broken.body.errorMessage)).toBe("Une erreur est survenue. Réessayez");
  });

  it("does not leak from one request into another", async () => {
    const answers = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => api().get("/nowhere").set(i % 2 ? FR : {})));
    expect(answers.map((a) => a.body.errorMessage)).toEqual(["Not found", "Introuvable", "Not found", "Introuvable", "Not found", "Introuvable"]);
  });

  it("says which password was wrong, whatever the language", async () => {
    const { token } = await registerAndLogin("admin@example.com");
    const res = await api().post("/users/password").set(bearer(token)).set(FR).send({ current: "wrong-one", password: "new-password" });
    expect(res.body.wrongPassword).toBe(true);
    expect(plain(res.body.errorMessage)).toBe("Le mot de passe actuel est incorrect");
  });

  it("fills in what the sentence is about", async () => {
    const w = await world();
    await seedDesk();
    const closed = await w.buy(FR, { quantity: 1, phone: "1" });
    expect(plain(closed.body.errorMessage)).toBe("8 chiffres commençant par 6 ou 7");
    const english = await w.buy({}, { phone: "1" });
    expect(english.body.errorMessage).toBe("8 digits starting with 6 or 7");

    const dates = await api().put(`/events/${w.event._id}`).set(bearer(w.owner.token)).set(FR).send({ endDate: "2000-01-01T00:00:00Z" });
    expect(plain(dates.body.errorMessage)).toBe("L'événement doit se terminer après son début");

    const merchant = await api().post("/admin/merchants").set(bearer(w.admin.token)).set(FR).send({ code: "1" });
    expect(plain(merchant.body.errorMessage)).toBe("Saisissez le code marchand : 3 à 30 lettres ou chiffres");
  });

  it("survives the reading of an uploaded file", async () => {
    const { token } = await registerOrganiser("owner@example.com");
    const text = await api().post("/uploads/posters").set(bearer(token)).set(FR).attach("poster", Buffer.from("not a picture"), "a.png");
    expect(plain(text.body.errorMessage)).toBe("Utilisez une image JPG, PNG ou WebP");
    const none = await api().post("/uploads/posters").set(bearer(token)).set(FR).field("x", "1");
    expect(plain(none.body.errorMessage)).toBe("Choisissez une seule image à envoyer");
    const big = await api().post("/uploads/posters").set(bearer(token)).set(FR).attach("poster", Buffer.alloc(9 * 1024 * 1024), "a.png");
    expect(plain(big.body.errorMessage)).toBe("Choisissez une image de moins de 8 Mo");
  });
});

describe("at the gate, in French", () => {
  it("says why a ticket is refused and keeps the code the screen reads", async () => {
    const w = await world();
    const { body: tickets } = await api().post(`/events/${w.event._id}/complimentary`).set(bearer(w.owner.token)).send({ email: "g@example.com", packageId: w.event.packages[0]._id });
    const scan = (code: string, query = "") => api().post(`/tickets/scan/${code}${query}`).set(bearer(w.owner.token)).set(FR);
    const early = await scan(tickets[0].code);
    expect([early.status, early.body.refusal]).toEqual([409, "early"]);
    expect(plain(early.body.errorMessage)).toMatch(/^Les entrées ne sont pas encore ouvertes\. Ouverture : (lun|mar|mer|jeu|ven|sam|dim)\./);
    await openGates();

    const unknown = await scan("nonsense!");
    expect([unknown.body.refusal, plain(unknown.body.errorMessage)]).toEqual(["unknown", "Ce code n'est pas un billet"]);
    expect((await scan(tickets[0].code)).body.admitted).toBe(true);
    const again = await scan(tickets[0].code);
    expect(again.body.refusal).toBe("used");
    expect(plain(again.body.errorMessage)).toMatch(/^Billet déjà validé à l'entrée : (lun|mar|mer|jeu|ven|sam|dim)\./);

    const { body: other } = await api().post("/events").set(bearer(w.owner.token)).send(eventBody({ title: "Autre Soirée" }));
    const elsewhere = await scan(tickets[0].code, `?event=${other._id}`);
    expect(elsewhere.body.refusal).toBe("other-event");
    expect(plain(elsewhere.body.errorMessage)).toBe("Ce billet est pour Buja Fest, et non pour Autre Soirée");
  });
});

describe("staff badges in French", () => {
  it("reads French role names, and reports each row's problem in French", async () => {
    const w = await world();
    const base = `/events/${w.event._id}/badges`;
    const csv = "nom complet;fonction;organisation\nAline;Médias;Interne\nEric;Contrôleurs;\nJo;Sécurité;Radio\nBo;Jongleur;\n";
    const res = await api().post(`${base}/import`).set(bearer(w.owner.token)).set(FR).send({ csv, dryRun: true });
    expect(res.status).toBe(200);
    expect(res.body.rows.map((r: any) => r.role)).toEqual(["media", "gate", "security", undefined]);
    expect(plain(res.body.rows[3].error)).toBe("« Jongleur » n'est pas une fonction. Utilisez Sécurité, Médias, Protocole, Promoteurs, Agents, Contrôleurs");
    const bad = await api().post(`${base}/import`).set(bearer(w.owner.token)).set(FR).send({ csv: "a;b\n1;2\n" });
    expect(plain(bad.body.errorMessage)).toBe("La première ligne doit nommer les colonnes : nom complet, fonction et organisation (facultative)");
  });

  it("prints the badge in French, leaving what the organiser typed as typed", async () => {
    const w = await world();
    const base = `/events/${w.event._id}/badges`;
    const add = (body: any) => api().post(base).set(bearer(w.owner.token)).send(body);
    const { body: one } = await add({ fullName: "Aline Uwase", role: "gate" });
    const { body: two } = await add({ fullName: "Eric", role: "media", organisation: "Security", zones: ["Media", "Stage front"] });

    const texts = await drawn(async () => {
      const pdf = await bytes(api().post(`${base}/pdf`).set(bearer(w.owner.token)).set(FR).send({ layout: "sheet", ids: [one._id, two._id] }));
      expect(pdf.status).toBe(200);
    });
    expect(texts).toEqual(expect.arrayContaining(["CONTRÔLEURS", "MÉDIAS", "Accès : Entrées", "Accès : Media, Devant de scène", "SCANNER POUR VÉRIFIER", "Interne", "Security"]));
    expect(texts.some((t) => t.endsWith("· page 1 sur 1"))).toBe(true);

    const english = await drawn(() => bytes(api().post(`${base}/pdf`).set(bearer(w.owner.token)).send({ layout: "sheet", ids: [one._id] })));
    expect(english).toEqual(expect.arrayContaining(["GATE SCANNERS", "Access: Entry gates", "SCAN TO VERIFY", "In-house"]));
  });

  it("keeps the language while a staff photo is being read", async () => {
    const w = await world();
    const base = `/events/${w.event._id}/badges`;
    const { body: badge } = await api().post(base).set(bearer(w.owner.token)).send({ fullName: "Aline", role: "gate" });
    const wrong = await api().post(`${base}/${badge._id}/photo`).set(bearer(w.owner.token)).set(FR).attach("photo", Buffer.from("nope"), "me.png");
    expect(plain(wrong.body.errorMessage)).toBe("Utilisez une image JPG, PNG ou WebP");
    const png = await sharp({ create: { width: 30, height: 40, channels: 3, background: "#336699" } }).png().toBuffer();
    expect((await api().post(`${base}/${badge._id}/photo`).set(bearer(w.owner.token)).set(FR).attach("photo", png, "me.png")).status).toBeLessThan(300);
  });
});

describe("what is printed and exported", () => {
  it("prints complimentary tickets in the language asked for", async () => {
    const w = await world();
    const { body: tickets } = await api().post(`/events/${w.event._id}/complimentary`).set(bearer(w.owner.token)).send({ email: "g@example.com", packageId: w.event.packages[0]._id });
    const print = (headers: any) => bytes(api().post(`/events/${w.event._id}/tickets/print`).set(bearer(w.owner.token)).set(headers).send({ ids: [tickets[0]._id] }));
    const french = await drawn(() => print(FR));
    expect(french).toEqual(expect.arrayContaining(["Billet TikEventz", "Code du billet", "Catégorie", "Valide", "couper"]));
    const english = await drawn(() => print({}));
    expect(english).toEqual(expect.arrayContaining(["TikEventz ticket", "Ticket code", "Package", "Valid", "cut"]));
  });

  it("heads the spreadsheets in French, marked so that Excel reads the accents", async () => {
    const w = await world();
    await w.buy();
    const start = await w.buy();
    await api().get(`/payments/${start.body.refId}`);
    const get = (path: string, headers: any = {}) => api().get(path).set(bearer(path.startsWith("/admin") ? w.admin.token : w.owner.token)).set(headers);

    const attendees = (await get(`/events/${w.event._id}/attendees.csv`, FR)).text;
    expect(attendees.startsWith("\ufeffbillet,catégorie,statut,téléphone,acheteur,e-mail,montant,devise,acheté_le,entrée_le\n")).toBe(true);
    expect((await get(`/events/${w.event._id}/attendees.csv`)).text.startsWith("ticket,package,status,")).toBe(true);

    const ledger = (await get("/admin/payments.csv", FR)).text;
    expect(ledger.startsWith("\ufeffréférence,id_transaction,événement,")).toBe(true);
    expect(ledger).toContain(",RÉUSSI,");
    expect((await get("/admin/payments.csv")).text).toContain(",SUCCESSFUL,");
  });
});

describe("what is sent later", () => {
  const buyAndCollect = async (w: Awaited<ReturnType<typeof world>>, headers: any) => {
    const start = await w.buy(headers);
    await api().get(`/payments/${start.body.refId}`);
    await drainOutbox();
    return start.body.refId;
  };

  it("emails the ticket in the language the buyer chose, else by their phone", async () => {
    const w = await world();
    // A Burundian number reads French until its owner says otherwise.
    const chosen = await buyAndCollect(w, { "X-Language": "en" });
    expect((await paymentModel.findOne({ refId: chosen }))!.language).toBe("en");
    expect(mail.sent[0].subject).toMatch(/^Your ticket .* for Buja Fest$/);

    mail.reset();
    await buyAndCollect(w, {});
    expect(mail.sent[0].subject).toMatch(/^Votre billet .* pour Buja Fest$/);
  });

  it("writes to an organiser in the language they signed up and logged in with", async () => {
    await registerAndLogin("admin@example.com");
    await userModel.updateOne({ email: "admin@example.com" }, { $set: { language: "fr" } });
    await drainOutbox();
    mail.reset();

    const signup = await api().post("/users/register").set("X-Language", "en").send({ firstName: "Olive", email: "o@example.com", password: "pw-123456", organisation: "Live", phoneNumber: { countryCode: "257", phone: "79000001" } });
    expect(signup.body.message).toMatch(/^Your account is awaiting approval/);
    await vi.waitFor(async () => { await drainOutbox(); expect(mail.sent).toHaveLength(2); });
    const to = (address: string) => mail.sent.find((m) => m.to === address);
    expect(to("o@example.com").subject).toBe("We received your TikEventz registration");
    expect(to("admin@example.com").subject).toBe("Nouvel organisateur en attente : Live");
    expect(to("admin@example.com").text).toContain("Activez-le ici :");

    // Logging in with French chosen is remembered, even though the account may not log in yet.
    await userModel.updateOne({ email: "o@example.com" }, { $set: { status: "active" } });
    await api().post("/users/login").set(FR).send({ username: "o@example.com", password: "pw-123456" });
    expect((await userModel.findOne({ email: "o@example.com" }))!.language).toBe("fr");
  });

  it("writes the reset email and SMS in the language of whoever asks", async () => {
    await registerAndLogin("admin@example.com"); // a Rwandan number: English unless asked
    await drainOutbox();
    mail.reset();
    await api().post("/users/forgot").set(FR).send({ email: "admin@example.com" });
    await vi.waitFor(async () => { await drainOutbox(); expect(mail.sent).toHaveLength(1); });
    expect(mail.sent[0].subject).toBe("Réinitialisez votre mot de passe TikEventz");

    await api().post("/users/forgot").set(FR).send({ email: "admin@example.com", via: "sms" });
    expect(smsMock.mock.calls.at(-1)![1]).toMatch(/^Votre code TikEventz est \d{6}\. Il expire dans 15 minutes\.$/);
    await api().post("/users/forgot").send({ email: "admin@example.com", via: "sms" });
    expect(smsMock.mock.calls.at(-1)![1]).toMatch(/^Your TikEventz code is \d{6}\./);
  });

  it("tells a buyer of a rejected payment in their own language, not the agent's", async () => {
    const w = await world();
    const desk = await seedDesk();
    const start = await w.buy({ "X-Language": "en" }, { provider: "merchant", merchantId: desk.merchants[0], transactionId: "TX-555" });
    expect(start.status).toBe(202);
    const refused = await api().post(`/agent/payments/${start.body.refId}/reject`).set(bearer(w.admin.token)).set(FR).send({});
    expect(refused.status).toBeLessThan(300);
    await vi.waitFor(async () => { await drainOutbox(); expect(mail.sent.length).toBeGreaterThan(0); });
    expect(mail.sent.at(-1).subject).toBe("Payment TX-555 not confirmed");
    expect(smsMock.mock.calls.at(-1)![1]).toBe("TikEventz: payment TX-555 could not be confirmed. No ticket was issued. Contact us if you paid.");
  });
});
