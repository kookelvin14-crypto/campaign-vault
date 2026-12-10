import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BlockfrostProvider,
  KoiosProvider,
  MeshWallet,
  output,
  TxBuilder,
  type NetworkInput,
} from "@meshsdk/core";

import { compileCampaignScripts } from "./campaign.js";
import { launchSettings, settingsRefFor } from "./settings.js";

// Publish CampaignVault on Cardano preprod.
//
//   just deploy-preprod
//
// The mnemonic stays in secrets/preprod.mnemonic (gitignored). The command
// prints the address that must be funded. With at least 20 ADA on that
// address it launches Settings, applies the campaign parameters, and locks
// both scripts in reference outputs.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const mnemonicPath = resolve(root, "secrets/preprod.mnemonic");
const protocolPath = resolve(root, "frontend/public/protocol.json");

function mnemonic(): string[] {
  if (!existsSync(mnemonicPath)) {
    mkdirSync(dirname(mnemonicPath), { recursive: true });
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    writeFileSync(mnemonicPath, `${words.join(" ")}\n`, { mode: 0o600 });
  }
  return readFileSync(mnemonicPath, "utf8").trim().split(/\s+/);
}

function providerFromEnv() {
  const blockfrost = (
    process.env.BLOCKFROST_PROJECT_ID ??
    process.env.PREPROD_BLOCKFROST_PROJECT_ID ??
    ""
  ).trim();
  if (blockfrost) return new BlockfrostProvider(blockfrost);
  const koios = (process.env.KOIOS_TOKEN ?? "").trim();
  return new KoiosProvider("preprod", koios);
}

async function waitForPublish(
  provider: { fetchUTxOs(txHash: string): Promise<unknown[]> },
  txHash: string,
): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) return;
    } catch {
      // The indexer has not seen the transaction yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Transaction ${txHash} was not confirmed in time.`);
}

async function lovelaceAt(address: string): Promise<bigint> {
  const response = await fetch("https://preprod.koios.rest/api/v1/address_info", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ _addresses: [address] }),
  });
  if (!response.ok) return 0n;
  const body = (await response.json()) as { balance?: string }[];
  return BigInt(body[0]?.balance ?? "0");
}

async function main(): Promise<void> {
  const words = mnemonic();
  const provider = providerFromEnv();
  const network: NetworkInput = "preprod";
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const balance = await lovelaceAt(address);
  console.log("Preprod funding address:");
  console.log(address);
  console.log(`Balance: ${balance} lovelace`);

  if (balance < 20_000_000n) {
    console.log("");
    console.log("Fund this address with at least 20 test ADA, then run just deploy-preprod again.");
    console.log("Faucet: https://docs.cardano.org/cardano-testnets/tools/faucet");
    return;
  }

  const launch = await launchSettings({ provider, wallet, network, applyDelay: 0 });
  await launch.built.sign();
  await launch.built.submit();
  await waitForPublish(provider, launch.built.txHash);
  const settings = settingsRefFor(launch.deployment, 0);
  const scripts = compileCampaignScripts({
    settings,
    feeAddress: address,
    feeBps: 150,
    networkId: 0,
  });
  const builder = new TxBuilder({ network, provider });
  const published = await builder.build(
    [
      output({
        address,
        value: { lovelace: 15_000_000n },
        scriptRef: { code: scripts.campaignScript, version: "V3" },
        label: "campaign-script",
      }),
      output({
        address,
        value: { lovelace: 15_000_000n },
        scriptRef: { code: scripts.identityScript, version: "V3" },
        label: "identity-script",
      }),
    ],
    { payer: wallet },
  );
  await published.sign();
  await published.submit();
  await waitForPublish(provider, published.txHash);

  const protocol = {
    network: "preprod",
    campaignAddress: scripts.campaignAddress,
    identityPolicyId: scripts.identityPolicyId,
    feeAddress: address,
    feeBps: 150,
    settingsPolicyId: settings.policyId,
    settingsTokenName: settings.tokenName,
    settingsAddress: settings.address,
    referenceTx: published.txHash,
  };
  mkdirSync(dirname(protocolPath), { recursive: true });
  writeFileSync(protocolPath, `${JSON.stringify(protocol, null, 2)}\n`);
  console.log(JSON.stringify(protocol, null, 2));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
