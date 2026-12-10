import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider, type BuiltTx, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { CampaignVault, splitFee, type CampaignUtxo } from "./campaign.js";
import { hasBundledBlueprint } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime, launchSettings, settingsRefFor } from "./settings.js";

// CampaignVault against a Yaci devnet: lock a pool, reject a claim before
// approval, approve, reject a short fee, claim, reject a second claim, reject
// an early refund, then refund a second pool once its deadline has passed.
// Skipped unless INDEXER_URL is set and the on-chain blueprint is bundled.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("CampaignVault on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET", () => {
      throw new Error("Devnet is live but no blueprint is bundled.");
    });
  });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

async function poll<T>(fn: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  let last!: T;
  for (let i = 0; i < 40; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

function lovelaceOf(utxo: UTxO): bigint {
  const hit = utxo.output.amount.find((asset) => asset.unit === "lovelace");
  return BigInt(hit?.quantity ?? 0);
}

async function mustFail(run: () => Promise<unknown>): Promise<void> {
  await expect(run()).rejects.toThrow();
}

(canRun ? describe : describe.skip)("CampaignVault on a Yaci devnet", () => {
  it("locks, approves, claims with a fee, and refunds after the deadline", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const wordsOf = () => {
      const brewed = MeshWallet.brew();
      return Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    };
    const brandWords = wordsOf();
    const creatorWords = wordsOf();
    const wallet = (words: string[]) =>
      new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
    const brand = wallet(brandWords);
    const creator = wallet(creatorWords);
    await brand.init();
    await creator.init();
    const brandAddress = await brand.getChangeAddress();
    const creatorAddress = await creator.getChangeAddress();

    const topup = async (address: string, ada: string) => {
      let last: unknown;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          await provider.addressTopup(address, ada);
          return;
        } catch (err) {
          last = err;
          await wait(2000);
        }
      }
      throw last instanceof Error ? last : new Error(`faucet topup of ${ada} ADA failed`);
    };
    const fund = async (address: string) => {
      await topup(address, "20");
      await topup(address, "8000");
      await topup(address, "8000");
      await poll(
        () => provider.fetchAddressUTxOs(address),
        (utxos) => utxos.length >= 3,
      );
    };
    await fund(brandAddress);
    await fund(creatorAddress);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: brandWords,
      },
      provider,
    );
    const launch = await launchSettings({ provider, wallet: brand, network, applyDelay: 0 });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = settingsRefFor(launch.deployment, 0);

    const shared = {
      provider,
      network,
      settings,
      feeAddress: brandAddress,
      feeBps: 150,
      networkId: 0 as const,
    };
    const brandVault = new CampaignVault({ ...shared, wallet: brand });
    const creatorVault = new CampaignVault({ ...shared, wallet: creator });

    const now = await chainTime(provider);
    const reward = 250_000_000n;
    const allocationAmount = 200_000_000n;
    const { fee, net } = splitFee(allocationAmount, 150);

    const created = await brandVault.createCampaign({
      deadline: now + 60 * 60 * 1000,
      approverAddress: brandAddress,
      lovelace: reward,
      brandAddress,
    });
    await waitForTx(provider, await signAndSubmit(created), brandVault.scripts.campaignAddress);

    const pool = (await brandVault.list()).find((row) => row.state.kind === "pool");
    expect(pool, "locked pool").toBeDefined();

    const added = await brandVault.addCreator(pool!, {
      creatorAddress,
      lovelace: allocationAmount,
      brandAddress,
    });
    await waitForTx(provider, await signAndSubmit(added), brandVault.scripts.campaignAddress);

    const rows = await brandVault.list();
    const allocation = rows.find(
      (row): row is CampaignUtxo & { state: { kind: "allocation" } } =>
        row.state.kind === "allocation",
    );
    const remaining = rows.find((row) => row.state.kind === "pool");
    expect(allocation, "creator allocation").toBeDefined();
    expect(remaining, "remaining pool").toBeDefined();
    expect(allocation!.state.approved).toBe(false);

    await mustFail(() =>
      creatorVault.claim(allocation!, creatorAddress, { allowUnapproved: true }),
    );

    const approved = await brandVault.approve(allocation!, brandAddress);
    await waitForTx(provider, await signAndSubmit(approved), brandVault.scripts.campaignAddress);
    const approvedUtxo = (await brandVault.list()).find((row) => row.state.kind === "allocation");
    expect(approvedUtxo?.state.kind === "allocation" && approvedUtxo.state.approved).toBe(true);

    await mustFail(() =>
      creatorVault.claim(approvedUtxo!, creatorAddress, { feeLovelace: fee - 1n }),
    );

    const claimed = await creatorVault.claim(approvedUtxo!, creatorAddress);
    const claimHash = await signAndSubmit(claimed);
    await waitForTx(provider, claimHash);

    const outputs = await provider.fetchUTxOs(claimHash);
    expect(outputs.some((utxo) => lovelaceOf(utxo) === fee)).toBe(true);
    expect(
      outputs.some(
        (utxo) => utxo.output.address === creatorAddress && lovelaceOf(utxo) === net,
      ),
    ).toBe(true);

    await mustFail(async () => {
      const again = await creatorVault.claim(approvedUtxo!, creatorAddress);
      await signAndSubmit(again);
    });

    await mustFail(() =>
      brandVault.refundPool(remaining!, brandAddress, { validFrom: now }),
    );

    const shortDeadline = (await chainTime(provider)) + 45_000;
    const short = await brandVault.createCampaign({
      deadline: shortDeadline,
      approverAddress: brandAddress,
      lovelace: 200_000_000n,
      brandAddress,
    });
    await waitForTx(provider, await signAndSubmit(short), brandVault.scripts.campaignAddress);
    const shortPool = (await brandVault.list()).find(
      (row) => row.state.kind === "pool" && row.state.deadline === shortDeadline,
    );
    expect(shortPool, "short campaign").toBeDefined();
    await waitUntil(provider, shortDeadline + 1_000);
    const refunded = await brandVault.refundPool(shortPool!, brandAddress);
    const refundHash = await signAndSubmit(refunded);
    await waitForTx(provider, refundHash);
    expect(refundHash).toMatch(/^[0-9a-f]{64}$/);
  }, 600_000);
});
