import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const FEE_ADDRESS =
  "addr_test1qqre5vfagave948ag6z7f5myv2ff9ls47zz259u6satca9r9r6wkrwldmm4s6hcy7x3wvz3z04tldrsxxxlyxlcs5nxqwdf7ts";
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

describe("ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it.each([true, false])("round-trips pause_protocol = %s and the fee through the datum", (paused) => {
    const value = { paused, feeBps: 50, feeAddress: FEE_ADDRESS };
    const next = { paused: !paused, feeBps: 100, feeAddress: FEE_ADDRESS };
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(value),
        next: protocolSettingsData(next),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor, 0).state).toEqual({
      ...value,
      pending: { value: next, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    const value = { paused: false, feeBps: 0, feeAddress: FEE_ADDRESS };
    const cbor = serializeData(
      settingsDatumToData({ current: protocolSettingsData(value), next: null, nextApply: null }),
      "Mesh",
    );
    expect(decodeSettings(cbor, 0).state).toEqual({ ...value, pending: null });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor, 0)).toThrow(/not a ProtocolSettings record/);
  });
});
