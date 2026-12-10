import { describe, expect, it } from "vitest";

import {
  campaignNftName,
  compileCampaignScripts,
  minimumReward,
  receiptTokenName,
  splitFee,
} from "./campaign.js";
import { hasBundledBlueprint } from "./contract.js";

const bundled = hasBundledBlueprint();

describe("campaign fee", () => {
  it("splits 200 ADA at 1.5% into a 3 ADA fee and the remainder", () => {
    const amount = 200_000_000n;
    const { fee, net } = splitFee(amount, 150);
    expect(fee).toBe(3_000_000n);
    expect(net).toBe(197_000_000n);
    expect(fee + net).toBe(amount);
  });

  it("rejects a fee outside 1–2%", () => {
    expect(() => splitFee(200_000_000n, 50)).toThrow();
    expect(() => splitFee(200_000_000n, 300)).toThrow();
  });

  it("asks for enough lovelace that the fee output can exist", () => {
    const min = minimumReward(150);
    const { fee, net } = splitFee(min, 150);
    expect(fee >= 2_000_000n).toBe(true);
    expect(net >= 2_000_000n).toBe(true);
  });
});

describe("campaign asset names", () => {
  it("derives a 32-byte nft and a distinct receipt", () => {
    const txHash = "ab".repeat(32);
    const nft = campaignNftName(txHash, 0);
    const again = campaignNftName(txHash, 1);
    const receipt = receiptTokenName(nft, 0, "c3".repeat(28));
    expect(nft).toHaveLength(64);
    expect(nft).not.toBe(again);
    expect(receipt).toHaveLength(64);
    expect(receipt).not.toBe(nft);
  });
});

(bundled ? describe : describe.skip)("campaign scripts", () => {
  it("applies settings and fee parameters to a stable script address", () => {
    const first = compileCampaignScripts({
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz",
      },
      feeAddress: "addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz",
      feeBps: 150,
      networkId: 0,
    });
    const second = compileCampaignScripts({
      settings: {
        policyId: "11".repeat(28),
        tokenName: "73657474696e6773",
        address: "addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz",
      },
      feeAddress: "addr_test1vz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzerspjrlsz",
      feeBps: 150,
      networkId: 0,
    });
    expect(first.campaignAddress).toMatch(/^addr_test1/);
    expect(first.identityPolicyId).toHaveLength(56);
    expect(first.campaignAddress).toBe(second.campaignAddress);
    expect(first.identityPolicyId).toBe(second.identityPolicyId);
  });
});
