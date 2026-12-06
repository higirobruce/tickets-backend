import { describe, it, expect, vi } from "vitest";
import { userModel } from "../models/users";
import { api, registerAndLogin } from "./helpers";

vi.mock("../services/sms", () => ({ default: vi.fn() }));

describe("what an account's record gives away", () => {
  it("never sends out a password, a reset code or a one-time password, hashed or not", async () => {
    const { token } = await registerAndLogin("admin@example.com");
    await userModel.updateOne({ email: "admin@example.com" }, { $set: { reset: { hash: "hash-of-a-code", expires: new Date(Date.now() + 60000) }, otp: "123456", passwordSet: { at: new Date() } } });
    const auth = { Authorization: `Bearer ${token}` };
    const list = await api().get("/users").set(auth);
    const one = await api().get(`/users/${list.body[0]._id}`).set(auth);
    const me = await api().get("/users/me").set(auth);
    for (const account of [list.body[0], one.body, me.body]) {
      expect(account.email).toBe("admin@example.com");
      for (const secret of ["password", "salt", "reset", "otp", "passwordSet"]) expect(account).not.toHaveProperty(secret);
    }
  });
});
