import { describe, it, expect } from "vitest";
import { africasTalking, plusNumber } from "../services/sms/africastalking";

describe("africa's talking sender", () => {
  it("puts a + in front of the number, which the library insists on", () => {
    expect(plusNumber("25779111111")).toBe("+25779111111");
    expect(plusNumber("+25779111111")).toBe("+25779111111");
    expect(plusNumber("+257 79 111 111")).toBe("+25779111111");
  });

  it("sends to the number with the +, from the sender id", async () => {
    const sent: any[] = [];
    const send = africasTalking({ username: "sandbox", apiKey: "k", senderId: "TIKEVENTZ", credentialEnv: "x" });
    // The library client is built on first send; swap in a recorder through its own module.
    const lib = require("africastalking");
    const original = lib;
    require.cache[require.resolve("africastalking")]!.exports = () => ({ SMS: { send: async (p: any) => { sent.push(p); return { SMSMessageData: { Recipients: [] } }; } } });
    try {
      await send("25779111111", "hello");
    } finally {
      require.cache[require.resolve("africastalking")]!.exports = original;
    }
    expect(sent).toEqual([{ to: "+25779111111", message: "hello", from: "TIKEVENTZ" }]);
  });
});
