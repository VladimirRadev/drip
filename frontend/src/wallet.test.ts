import { describe, expect, it } from "vitest";
import { refused } from "./wallet";

describe("refused", () => {
  it("tells a refusal from a transient failure, so silent reconnect only forgets a refused wallet", () => {
    expect(refused({ code: -3, info: "Refused" })).toBe(true);
    expect(refused(new Error("User rejected the request"))).toBe(true);
    expect(refused({ code: -2, info: "Remote API with channel 'cardano-authenticator' was shutdown" })).toBe(false);
    expect(refused(new Error("timeout"))).toBe(false);
    expect(refused(undefined)).toBe(false);
  });
});
