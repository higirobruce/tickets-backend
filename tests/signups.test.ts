import { describe, it, expect, vi, afterEach } from "vitest";
import { api, registerOrganiser, seedEvent } from "./helpers";
import { userModel } from "../models/users";
import { removeSignups, waitingSignups } from "../services/signups";

const signUp = (email: string, extra: Record<string, unknown> = {}) =>
  api().post("/users/register").send({ firstName: "Aline", email, password: "pw-123456", organisation: "Aline Events", ...extra });

describe("false sign-ups", () => {
  it("refuses temporary mailboxes, including their subdomains", async () => {
    for (const email of ["a@petchi.uk", "b@Mailinator.com", "c@mail.bwmyga.com"]) {
      const res = await signUp(email);
      expect(res.status).toBe(400);
      expect(res.body.errorMessage).toMatch(/temporary mailboxes/);
    }
    expect(await userModel.countDocuments()).toBe(0);
    expect((await signUp("d@notpetchi.uk")).status).toBe(201);
  });

  it("counts every spelling of a Gmail address as the same one", async () => {
    expect((await signUp("aisss56@gmail.com")).status).toBe(201);
    for (const email of ["ais.ss56@gmail.com", "A.I.S.S.S.56@gmail.com", "aisss56+two@gmail.com", "aisss56@googlemail.com"]) {
      expect((await signUp(email)).status).toBe(409);
    }
    expect((await signUp("aisss5@gmail.com")).status).toBe(201);
    expect((await signUp("aisss567@gmail.com")).status).toBe(201);
    // Dots matter everywhere else.
    expect((await signUp("jean.paul@example.com")).status).toBe(201);
    expect((await signUp("jeanpaul@example.com")).status).toBe(201);
  });

  it("makes no account for a script that fills the hidden field, without saying so", async () => {
    const res = await signUp("bot@example.com", { hp: "http://spam.example" });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ loggedIn: false, message: expect.stringMatching(/awaiting approval/) });
    expect(await userModel.countDocuments()).toBe(0);
  });

  describe("robot check", () => {
    const answer = (ok: boolean) => vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ success: ok })));
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it("does nothing while no secret key is set", async () => {
      const spy = answer(false);
      expect((await signUp("nokey@example.com")).status).toBe(201);
      expect(spy).not.toHaveBeenCalled();
    });

    it("refuses a form with no token, or a token Cloudflare does not accept", async () => {
      vi.stubEnv("TURNSTILE_SECRET_KEY", "secret");
      const spy = answer(false);
      const none = await signUp("none@example.com");
      expect(none.status).toBe(400);
      expect(none.body.captcha).toBe(true);
      expect(spy).not.toHaveBeenCalled();
      const bad = await signUp("bad@example.com", { captcha: "forged" });
      expect(bad.status).toBe(400);
      expect(bad.body.captcha).toBe(true);
      expect(await userModel.countDocuments()).toBe(0);
    });

    it("creates the account when Cloudflare accepts the token, sending the secret and the token", async () => {
      vi.stubEnv("TURNSTILE_SECRET_KEY", "secret");
      const spy = answer(true);
      expect((await signUp("human@example.com", { captcha: "good-token" })).status).toBe(201);
      const [url, init] = spy.mock.calls[0] as [string, RequestInit];
      expect(url).toMatch(/challenges\.cloudflare\.com/);
      const sent = new URLSearchParams(String(init.body));
      expect(sent.get("secret")).toBe("secret");
      expect(sent.get("response")).toBe("good-token");
      expect(await userModel.countDocuments({ email: "human@example.com" })).toBe(1);
    });

    it("lets people sign up when Cloudflare cannot be reached", async () => {
      vi.stubEnv("TURNSTILE_SECRET_KEY", "secret");
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
      vi.spyOn(console, "warn").mockImplementation(() => {});
      expect((await signUp("outage@example.com", { captcha: "token" })).status).toBe(201);
    });
  });

  it("removes only sign-ups still waiting since the day given", async () => {
    await registerOrganiser("approved@example.com");
    for (const email of ["old@example.com", "fake1@example.com", "fake2@example.com", "real@example.com", "has-event@example.com"]) await signUp(email);
    // Set directly: Mongoose will not change createdAt itself.
    await userModel.collection.updateOne({ email: "old@example.com" }, { $set: { createdAt: new Date("2020-01-01") } });
    const owner = (await userModel.findOne({ email: "has-event@example.com" }))!;
    await seedEvent({ owner: owner._id });

    const found = await waitingSignups(new Date(Date.now() - 60 * 60 * 1000), ["Real@example.com"]);
    expect(found.map((a) => a.email).sort()).toEqual(["fake1@example.com", "fake2@example.com"]);

    // Approved between listing and removing: stays.
    await userModel.updateOne({ email: "fake2@example.com" }, { $set: { status: "active" } });
    expect((await removeSignups(found)).removed).toBe(1);
    expect((await userModel.find().distinct("email")).sort()).toEqual(["approved@example.com", "fake2@example.com", "has-event@example.com", "old@example.com", "real@example.com"]);
  });
});
