import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BlockfrostProvider,
  KoiosProvider,
  MeshWallet,
  output,
  resolveScriptHash,
  TxBuilder,
  type IFetcher,
  type NetworkInput,
} from "@meshsdk/core";

import { LANGUAGE_VERSION } from "./contract.js";
import { CampaignVault, compileCampaignScripts } from "./campaign.js";
import { chainTime, launchSettings, settingsRefFor } from "./settings.js";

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
const settingsPath = resolve(root, "secrets/settings.json");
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
  const provider = koios ? new KoiosProvider("preprod", koios) : new KoiosProvider("preprod");
  // Campaign builders ask for Blockfrost's `blocks/latest`. Koios serves `/tip`.
  const originalGet = provider.get.bind(provider);
  provider.get = async (url: string) => {
    if (url === "blocks/latest" || url.endsWith("/blocks/latest")) {
      const tip = await originalGet("tip");
      const row = (Array.isArray(tip) ? tip[0] : tip) as {
        block_time?: number;
        abs_slot?: number;
        block_no?: number;
      };
      return { time: Number(row.block_time), slot: Number(row.abs_slot), height: Number(row.block_no) };
    }
    return originalGet(url);
  };
  return provider;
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

  await splitFunding(provider, wallet, address, network);

  const saved = loadSettings();
  let settingsTx: string;
  let deployment: Parameters<typeof settingsRefFor>[0];
  if (saved) {
    deployment = saved.deployment;
    settingsTx = saved.settingsTx;
    console.log(`Reusing Settings from ${settingsTx}`);
  } else {
    const launch = await launchSettings({ provider, wallet, network, applyDelay: 0 });
    await launch.built.sign();
    await launch.built.submit();
    await waitForPublish(provider, launch.built.txHash);
    deployment = launch.deployment;
    settingsTx = launch.built.txHash;
    writeFileSync(
      settingsPath,
      `${JSON.stringify({ ...deployment, settingsTx }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }
  const settings = settingsRefFor(deployment, 0);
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
        address: scripts.campaignAddress,
        value: { lovelace: 30_000_000n },
        scriptRef: { code: scripts.campaignScript, version: "V3" },
        label: "campaign-script",
      }),
      output({
        address: scripts.campaignAddress,
        value: { lovelace: 30_000_000n },
        scriptRef: { code: scripts.identityScript, version: "V3" },
        label: "identity-script",
      }),
    ],
    { payer: wallet },
  );
  await published.sign();
  await published.submit();
  await waitForPublish(provider, published.txHash);

  const protocol: Record<string, unknown> = {
    network: "preprod",
    campaignAddress: scripts.campaignAddress,
    campaignScriptHash: resolveScriptHash(scripts.campaignScript, LANGUAGE_VERSION),
    identityPolicyId: scripts.identityPolicyId,
    feeAddress: address,
    feeBps: 150,
    settingsPolicyId: settings.policyId,
    settingsTokenName: settings.tokenName,
    settingsAddress: settings.address,
    settingsTx,
    referenceTx: published.txHash,
  };
  writeProtocol(protocol);
  console.log(JSON.stringify(protocol, null, 2));

  const smoke = await smokeCampaign({ provider, wallet, network, address, settings, scripts });
  Object.assign(protocol, smoke);
  writeProtocol(protocol);
  console.log(JSON.stringify(smoke, null, 2));
}

function loadSettings(): {
  deployment: Parameters<typeof settingsRefFor>[0];
  settingsTx: string;
} | null {
  if (!existsSync(settingsPath)) return null;
  const raw = JSON.parse(readFileSync(settingsPath, "utf8")) as {
    seedUtxo: { txHash: string; outputIndex: number };
    authKeyHash: string;
    applyDelay: number;
    settingsTx: string;
  };
  return { deployment: raw, settingsTx: raw.settingsTx };
}

function writeProtocol(protocol: Record<string, unknown>): void {
  mkdirSync(dirname(protocolPath), { recursive: true });
  writeFileSync(protocolPath, `${JSON.stringify(protocol, null, 2)}\n`);
}

async function splitFunding(
  provider: IFetcher & { fetchAddressUTxOs(address: string): Promise<unknown[]> },
  wallet: MeshWallet,
  address: string,
  network: NetworkInput,
): Promise<void> {
  const utxos = await provider.fetchAddressUTxOs(address);
  if (utxos.length >= 3) return;
  const builder = new TxBuilder({ network, provider });
  const built = await builder.build(
    [
      output({ address, value: { lovelace: 5_000_000n }, label: "collateral" }),
      output({ address, value: { lovelace: 40_000_000n }, label: "seed" }),
      output({ address, value: { lovelace: 40_000_000n }, label: "pay" }),
    ],
    { payer: wallet },
  );
  await built.sign();
  await built.submit();
  await waitForPublish(provider, built.txHash);
  console.log(`Split the funding UTxO: ${built.txHash}`);
}

async function smokeCampaign(input: {
  provider: IFetcher & { fetchUTxOs(txHash: string): Promise<unknown[]> };
  wallet: MeshWallet;
  network: NetworkInput;
  address: string;
  settings: { policyId: string; tokenName: string; address: string };
  scripts: { campaignAddress: string };
}): Promise<Record<string, string>> {
  const vault = new CampaignVault({
    provider: input.provider as never,
    network: input.network,
    wallet: input.wallet,
    settings: input.settings,
    feeAddress: input.address,
    feeBps: 150,
    networkId: 0,
  });
  const deadline = (await chainTime(input.provider)) + 60 * 60 * 1000;
  const created = await vault.createCampaign({
    deadline,
    approverAddress: input.address,
    lovelace: 250_000_000n,
    brandAddress: input.address,
  });
  await created.sign();
  await created.submit();
  await waitForPublish(input.provider, created.txHash);

  const pool = (await vault.list()).find((row) => row.state.kind === "pool");
  if (!pool) throw new Error("The smoke-test campaign pool was not found.");
  const added = await vault.addCreator(pool, {
    creatorAddress: input.address,
    lovelace: 200_000_000n,
    brandAddress: input.address,
  });
  await added.sign();
  await added.submit();
  await waitForPublish(input.provider, added.txHash);

  const allocation = (await vault.list()).find((row) => row.state.kind === "allocation");
  if (!allocation) throw new Error("The smoke-test allocation was not found.");
  const approved = await vault.approve(allocation, input.address);
  await approved.sign();
  await approved.submit();
  await waitForPublish(input.provider, approved.txHash);

  const approvedUtxo = (await vault.list()).find((row) => row.state.kind === "allocation");
  if (!approvedUtxo) throw new Error("The approved allocation was not found.");
  const claimed = await vault.claim(approvedUtxo, input.address);
  await claimed.sign();
  await claimed.submit();
  await waitForPublish(input.provider, claimed.txHash);

  return {
    smokeCreateTx: created.txHash,
    smokeAddTx: added.txHash,
    smokeApproveTx: approved.txHash,
    smokeClaimTx: claimed.txHash,
  };
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
