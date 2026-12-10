import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import {
  applyParamsToScript,
  deserializeAddress,
  deserializeDatum,
  type BuiltTx,
  type Data,
  type IFetcher,
  guard,
  mConStr0,
  mConStr1,
  mint,
  type NetworkInput,
  output,
  referenceInput,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  spend,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  LANGUAGE_VERSION,
  type Blueprint,
  type GiftCardProvider,
  type SettingsRef,
} from "./contract.js";
import { chainTime } from "./settings.js";

// Off-chain half of CampaignVault. Datums and redeemers follow the CIP-57
// blueprint in ../blueprint/plutus.json (vault/types). Authorization and the
// pause flag are enforced on-chain; this module only builds the transactions.

export const MIN_FEE_BPS = 100;
export const MAX_FEE_BPS = 200;
export const FEE_DENOMINATOR = 10_000n;
export const MIN_OUTPUT_LOVELACE = 2_000_000n;

export type CampaignScripts = {
  campaignScript: string;
  campaignAddress: string;
  identityScript: string;
  identityPolicyId: string;
  feeAddress: string;
  feeBps: number;
};

export type PoolState = {
  kind: "pool";
  brandAddress: string;
  approver: CredentialRef;
  deadline: number;
  nftName: string;
  nextNonce: number;
  lovelace: bigint;
};

export type AllocationState = {
  kind: "allocation";
  brand: CredentialRef;
  approver: CredentialRef;
  creator: CredentialRef;
  deadline: number;
  nftName: string;
  receiptName: string;
  amount: bigint;
  approved: boolean;
  lovelace: bigint;
};

export type CredentialRef = { type: "key" | "script"; hash: string };

export type CampaignUtxo = UTxO & { state: PoolState | AllocationState };

type Parsed =
  | { tag: "constr"; index: number; fields: unknown[] }
  | { tag: "bytes"; bytes: string }
  | { tag: "int"; int: bigint }
  | { tag: "list"; items: unknown[] };

function parseNode(data: unknown): Parsed {
  if (typeof data === "bigint" || typeof data === "number") {
    return { tag: "int", int: BigInt(data) };
  }
  if (typeof data === "string") return { tag: "bytes", bytes: data };
  if (Array.isArray(data)) return { tag: "list", items: data };
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    const indexField = record.alternative ?? record.constructor;
    if (typeof indexField === "number" || typeof indexField === "bigint") {
      const index = Number(indexField);
      const fields = Array.isArray(record.fields) ? record.fields : [];
      return { tag: "constr", index, fields };
    }
    if ("bytes" in record && record.bytes != null) {
      return { tag: "bytes", bytes: String(record.bytes) };
    }
    if ("int" in record && record.int != null) {
      return { tag: "int", int: BigInt(record.int as string | number | bigint) };
    }
  }
  throw new Error(
    `Unrecognised Plutus data while reading a campaign datum: ${JSON.stringify(data)?.slice(0, 500)}`,
  );
}

function expectConstr(data: unknown): { index: number; fields: unknown[] } {
  const node = parseNode(data);
  if (node.tag !== "constr") throw new Error("Expected a Plutus constructor.");
  return node;
}

function expectBytes(data: unknown): string {
  const node = parseNode(data);
  if (node.tag !== "bytes") throw new Error("Expected a byte string.");
  return node.bytes;
}

function expectInt(data: unknown): bigint {
  const node = parseNode(data);
  if (node.tag !== "int") throw new Error("Expected an integer.");
  return node.int;
}

/** Protocol fee, rounded down, and the creator's share. Matches `split_fee`. */
export function splitFee(amount: bigint, feeBps: number): { fee: bigint; net: bigint } {
  if (feeBps < MIN_FEE_BPS || feeBps > MAX_FEE_BPS) {
    throw new Error(`Fee must be between ${MIN_FEE_BPS} and ${MAX_FEE_BPS} basis points.`);
  }
  const fee = (amount * BigInt(feeBps)) / FEE_DENOMINATOR;
  return { fee, net: amount - fee };
}

/** Minimum lovelace that still pays at least 2 ADA of protocol fee. */
export function minimumReward(feeBps: number): bigint {
  const feeBpsN = BigInt(feeBps);
  const raw = (MIN_OUTPUT_LOVELACE * FEE_DENOMINATOR + feeBpsN - 1n) / feeBpsN;
  const { fee, net } = splitFee(raw, feeBps);
  if (fee >= MIN_OUTPUT_LOVELACE && net >= MIN_OUTPUT_LOVELACE) return raw;
  return raw + 1n;
}

function blake2b256Hex(hex: string): string {
  return bytesToHex(blake2b(hexToBytes(hex), { dkLen: 32 }));
}

function u64be(value: number): string {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(value));
  return bytes.toString("hex");
}

/** blake2b-256 asset name of the one-shot campaign NFT. */
export function campaignNftName(txHash: string, outputIndex: number): string {
  return blake2b256Hex(txHash + u64be(outputIndex));
}

/** blake2b-256 receipt name bound to one pool, nonce and creator. */
export function receiptTokenName(
  nftName: string,
  nonce: number,
  creatorHash: string,
): string {
  return blake2b256Hex(nftName + u64be(nonce) + creatorHash);
}

export function credentialOfAddress(address: string): CredentialRef {
  const info = deserializeAddress(address);
  if (info.scriptHash) return { type: "script", hash: info.scriptHash.toLowerCase() };
  if (info.pubKeyHash) return { type: "key", hash: info.pubKeyHash.toLowerCase() };
  throw new Error(`Address ${address} has no Shelley payment credential.`);
}

export function paymentKeyHash(address: string): string {
  const credential = credentialOfAddress(address);
  if (credential.type !== "key") {
    throw new Error("A script address cannot sign this transaction.");
  }
  return credential.hash;
}

function credentialData(credential: CredentialRef): Data {
  return credential.type === "key"
    ? mConStr0([credential.hash])
    : mConStr1([credential.hash]);
}

/**
 * Plutus `Address`: payment credential and an optional inline stake credential.
 * Enterprise addresses encode the stake field as `None`.
 */
export function addressData(address: string): Data {
  const info = deserializeAddress(address);
  const payment = info.scriptHash
    ? mConStr1([info.scriptHash])
    : mConStr0([info.pubKeyHash]);
  let stake: Data = mConStr1([]);
  if (info.stakeCredentialHash) {
    stake = mConStr0([mConStr0([mConStr0([info.stakeCredentialHash])])]);
  } else if (info.stakeScriptCredentialHash) {
    stake = mConStr0([mConStr0([mConStr1([info.stakeScriptCredentialHash])])]);
  }
  return mConStr0([payment, stake]);
}

function boolData(value: boolean): Data {
  return value ? mConStr1([]) : mConStr0([]);
}

const ADA_POLICY = "";
const ADA_NAME = "";

function poolData(input: {
  brand: CredentialRef;
  approver: CredentialRef;
  deadline: number;
  identityPolicyId: string;
  nftName: string;
  nextNonce: number;
}): Data {
  return mConStr0([
    credentialData(input.brand),
    credentialData(input.approver),
    input.deadline,
    input.identityPolicyId,
    input.nftName,
    ADA_POLICY,
    ADA_NAME,
    input.nextNonce,
  ]);
}

function allocationData(input: {
  brand: CredentialRef;
  approver: CredentialRef;
  creator: CredentialRef;
  deadline: number;
  identityPolicyId: string;
  nftName: string;
  receiptName: string;
  amount: bigint;
  approved: boolean;
}): Data {
  return mConStr1([
    credentialData(input.brand),
    credentialData(input.approver),
    credentialData(input.creator),
    input.deadline,
    input.identityPolicyId,
    input.nftName,
    input.receiptName,
    ADA_POLICY,
    ADA_NAME,
    Number(input.amount),
    boolData(input.approved),
  ]);
}

function payoutData(tag: string, kind: "creator" | "fee" | "refund"): Data {
  const index = kind === "creator" ? 0 : kind === "fee" ? 1 : 2;
  const kindData = index === 0 ? mConStr0([]) : index === 1 ? mConStr1([]) : mConStr2Empty();
  return mConStr0([tag, kindData]);
}

function mConStr2Empty(): Data {
  return { alternative: 2, fields: [] };
}

function lovelaceOf(utxo: UTxO): bigint {
  const hit = utxo.output.amount.find((asset) => asset.unit === "lovelace");
  return BigInt(hit?.quantity ?? 0);
}

function parseCredential(data: unknown): CredentialRef {
  const node = expectConstr(data);
  const hash = expectBytes(node.fields[0]);
  if (node.index === 0) return { type: "key", hash };
  if (node.index === 1) return { type: "script", hash };
  throw new Error("Unknown credential constructor.");
}

export function parseCampaignDatum(
  plutusData: string,
): PoolState | AllocationState | undefined {
  let decoded: unknown;
  try {
    decoded = deserializeDatum(plutusData);
  } catch {
    return undefined;
  }
  const node = parseNode(decoded);
  if (node.tag !== "constr") return undefined;
  if (node.index === 0 && node.fields.length === 8) {
    return {
      kind: "pool",
      brandAddress: "",
      approver: parseCredential(node.fields[1]),
      deadline: Number(expectInt(node.fields[2])),
      nftName: expectBytes(node.fields[4]),
      nextNonce: Number(expectInt(node.fields[7])),
      lovelace: 0n,
    };
  }
  if (node.index === 1 && node.fields.length === 11) {
    return {
      kind: "allocation",
      brand: parseCredential(node.fields[0]),
      approver: parseCredential(node.fields[1]),
      creator: parseCredential(node.fields[2]),
      deadline: Number(expectInt(node.fields[3])),
      nftName: expectBytes(node.fields[5]),
      receiptName: expectBytes(node.fields[6]),
      amount: expectInt(node.fields[9]),
      approved: expectConstr(node.fields[10]).index === 1,
      lovelace: 0n,
    };
  }
  return undefined;
}

function requireBlueprint(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint is bundled. Run `just build` so on-chain writes blueprint/plutus.json.",
    );
  }
  return bundledBlueprint;
}

export function compileCampaignScripts(input: {
  settings: SettingsRef;
  feeAddress: string;
  feeBps: number;
  networkId: 0 | 1;
}): CampaignScripts {
  if (input.feeBps < MIN_FEE_BPS || input.feeBps > MAX_FEE_BPS) {
    throw new Error(`Fee must be between ${MIN_FEE_BPS} and ${MAX_FEE_BPS} basis points.`);
  }
  const blueprint = requireBlueprint();
  const campaignCode = findValidator(blueprint, "campaign.spend");
  const identityCode = findValidator(blueprint, "identity.mint");
  const campaignScript = applyParamsToScript(campaignCode, [
    input.settings.policyId,
    input.settings.tokenName,
    addressData(input.feeAddress),
    input.feeBps,
  ]);
  const campaignHash = resolveScriptHash(campaignScript, LANGUAGE_VERSION);
  const identityScript = applyParamsToScript(identityCode, [campaignHash]);
  const identityPolicyId = resolveScriptHash(identityScript, LANGUAGE_VERSION);
  return {
    campaignScript,
    campaignAddress: resolvePlutusScriptAddress(
      { code: campaignScript, version: LANGUAGE_VERSION },
      input.networkId,
    ),
    identityScript,
    identityPolicyId,
    feeAddress: input.feeAddress,
    feeBps: input.feeBps,
  };
}

export type CampaignVaultInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  wallet: TxWallet;
  settings: SettingsRef;
  feeAddress: string;
  feeBps?: number;
  networkId?: 0 | 1;
};

export class CampaignVault {
  private readonly provider: GiftCardProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly builder: TxBuilder;
  readonly scripts: CampaignScripts;

  constructor(input: CampaignVaultInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const networkId = input.networkId ?? (input.network === "mainnet" ? 1 : 0);
    this.scripts = compileCampaignScripts({
      settings: input.settings,
      feeAddress: input.feeAddress,
      feeBps: input.feeBps ?? 150,
      networkId,
    });
  }

  private async withSettings<T>(spendAndRest: T[]): Promise<BuiltTx> {
    const settingsUtxo = await findSettingsUtxo(this.provider, this.settings);
    if (settingsUtxo === undefined) {
      throw new Error(
        "Settings UTxO not found. Launch the contracts-library Settings instance before locking a campaign.",
      );
    }
    return this.builder.build(
      [
        ...(spendAndRest as never[]),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
      ],
      { payer: this.wallet },
    );
  }

  private async validNow(): Promise<number> {
    return chainTime(this.provider);
  }

  /** Mint the campaign NFT and lock `lovelace` at the campaign script. */
  createCampaign = async (input: {
    deadline: number;
    approverAddress: string;
    lovelace: bigint;
    brandAddress: string;
  }): Promise<BuiltTx> => {
    const { fee, net } = splitFee(input.lovelace, this.scripts.feeBps);
    if (fee < MIN_OUTPUT_LOVELACE || net < MIN_OUTPUT_LOVELACE) {
      throw new Error(
        `Lock at least ${minimumReward(this.scripts.feeBps)} lovelace so the fee and the creator payout each cover a minimum output.`,
      );
    }
    const now = await this.validNow();
    if (input.deadline <= now) {
      throw new Error("The deadline must be in the future.");
    }
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("The wallet has no UTxOs to seed the campaign NFT.");
    const nftName = campaignNftName(seed.txHash, seed.outputIndex);
    const unit = this.scripts.identityPolicyId + nftName;
    const brand = credentialOfAddress(input.brandAddress);
    const approver = credentialOfAddress(input.approverAddress);
    return this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: { code: this.scripts.identityScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([mConStr0([seed.txHash, seed.outputIndex])]) },
          assets: { [nftName]: 1n },
          label: "identity",
        }),
        output({
          address: this.scripts.campaignAddress,
          value: { lovelace: input.lovelace, [unit]: 1n },
          datum: {
            type: "inline",
            data: poolData({
              brand,
              approver,
              deadline: input.deadline,
              identityPolicyId: this.scripts.identityPolicyId,
              nftName,
              nextNonce: 0,
            }),
          },
          label: "pool",
        }),
        validity({ from: now, until: now + 180_000 }),
        guard.pubKey({ keyHash: paymentKeyHash(input.brandAddress) }),
      ],
      { payer: this.wallet },
    );
  };

  /** UTxOs at the campaign address, with their datums decoded. */
  list = async (fetcher: IFetcher = this.provider): Promise<CampaignUtxo[]> => {
    const utxos = await fetcher.fetchAddressUTxOs(this.scripts.campaignAddress);
    const decoded: CampaignUtxo[] = [];
    for (const utxo of utxos) {
      const raw = utxo.output.plutusData;
      if (!raw) continue;
      const state = parseCampaignDatum(raw);
      if (!state) continue;
      state.lovelace = lovelaceOf(utxo);
      if (state.kind === "pool") {
        state.brandAddress = "";
      }
      decoded.push(Object.assign(utxo, { state }));
    }
    return decoded;
  };

  addCreator = async (
    pool: UTxO,
    input: { creatorAddress: string; lovelace: bigint; brandAddress: string },
  ): Promise<BuiltTx> => {
    const raw = pool.output.plutusData;
    if (!raw) throw new Error("Pool UTxO has no datum.");
    const state = parseCampaignDatum(raw);
    if (!state || state.kind !== "pool") throw new Error("That UTxO is not a campaign pool.");
    const poolLovelace = lovelaceOf(pool);
    if (poolLovelace < input.lovelace + MIN_OUTPUT_LOVELACE) {
      throw new Error("The pool must keep at least 2 ADA after the allocation.");
    }
    const { fee, net } = splitFee(input.lovelace, this.scripts.feeBps);
    if (fee < MIN_OUTPUT_LOVELACE || net < MIN_OUTPUT_LOVELACE) {
      throw new Error("That allocation is too small to pay the protocol fee.");
    }
    const creator = credentialOfAddress(input.creatorAddress);
    const brand = credentialOfAddress(input.brandAddress);
    const approver = state.approver;
    const receipt = receiptTokenName(state.nftName, state.nextNonce, creator.hash);
    const nftUnit = this.scripts.identityPolicyId + state.nftName;
    const receiptUnit = this.scripts.identityPolicyId + receipt;
    const now = await this.validNow();
    return this.withSettings([
      spend.plutus({
        utxo: pool,
        script: { code: this.scripts.campaignScript, version: LANGUAGE_VERSION },
        redeemer: {
          data: (tx) =>
            mConStr0([
              credentialData(creator),
              Number(input.lovelace),
              0,
              tx.output("continuation"),
              tx.output("allocation"),
            ]),
        },
        label: "pool",
      }),
      mint.plutus({
        script: { code: this.scripts.identityScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr1([]) },
        assets: { [receipt]: 1n },
        label: "receipt",
      }),
      output({
        address: this.scripts.campaignAddress,
        value: { lovelace: poolLovelace - input.lovelace, [nftUnit]: 1n },
        datum: {
          type: "inline",
          data: poolData({
            brand,
            approver,
            deadline: state.deadline,
            identityPolicyId: this.scripts.identityPolicyId,
            nftName: state.nftName,
            nextNonce: state.nextNonce + 1,
          }),
        },
        label: "continuation",
      }),
      output({
        address: this.scripts.campaignAddress,
        value: { lovelace: input.lovelace, [receiptUnit]: 1n },
        datum: {
          type: "inline",
          data: allocationData({
            brand,
            approver,
            creator,
            deadline: state.deadline,
            identityPolicyId: this.scripts.identityPolicyId,
            nftName: state.nftName,
            receiptName: receipt,
            amount: input.lovelace,
            approved: false,
          }),
        },
        label: "allocation",
      }),
      validity({ from: now, until: Math.min(state.deadline - 1, now + 180_000) }),
      guard.pubKey({ keyHash: paymentKeyHash(input.brandAddress) }),
    ]);
  };

  approve = async (allocation: UTxO, approverAddress: string): Promise<BuiltTx> => {
    const state = this.readAllocation(allocation);
    if (state.approved) throw new Error("This allocation is already approved.");
    const now = await this.validNow();
    const receiptUnit = this.scripts.identityPolicyId + state.receiptName;
    return this.withSettings([
      spend.plutus({
        utxo: allocation,
        script: { code: this.scripts.campaignScript, version: LANGUAGE_VERSION },
        redeemer: {
          data: (tx) => mConStr1([tx.output("continuation")]),
        },
        label: "allocation",
      }),
      output({
        address: this.scripts.campaignAddress,
        value: { lovelace: lovelaceOf(allocation), [receiptUnit]: 1n },
        datum: {
          type: "inline",
          data: allocationData({
            brand: state.brand,
            approver: state.approver,
            creator: state.creator,
            deadline: state.deadline,
            identityPolicyId: this.scripts.identityPolicyId,
            nftName: state.nftName,
            receiptName: state.receiptName,
            amount: state.amount,
            approved: true,
          }),
        },
        label: "continuation",
      }),
      validity({ from: now, until: Math.min(state.deadline - 1, now + 180_000) }),
      guard.pubKey({ keyHash: paymentKeyHash(approverAddress) }),
    ]);
  };

  /**
   * Pay the creator `amount - fee` and the protocol fee address `fee`.
   * `feeLovelace` overrides the fee output (used to show a wrong fee is rejected).
   */
  claim = async (
    allocation: UTxO,
    creatorAddress: string,
    options?: { feeLovelace?: bigint; allowUnapproved?: boolean },
  ): Promise<BuiltTx> => {
    const state = this.readAllocation(allocation);
    if (!state.approved && !options?.allowUnapproved) {
      throw new Error("The approver has not signed this allocation yet.");
    }
    const { fee, net } = splitFee(state.amount, this.scripts.feeBps);
    const paidFee = options?.feeLovelace ?? fee;
    const now = await this.validNow();
    const receiptUnit = this.scripts.identityPolicyId + state.receiptName;
    return this.withSettings([
      spend.plutus({
        utxo: allocation,
        script: { code: this.scripts.campaignScript, version: LANGUAGE_VERSION },
        redeemer: {
          data: (tx) => mConStr2([tx.output("creator"), tx.output("fee")]),
        },
        label: "allocation",
      }),
      output({
        address: creatorAddress,
        value: { lovelace: net, [receiptUnit]: 1n },
        datum: { type: "inline", data: payoutData(state.receiptName, "creator") },
        label: "creator",
      }),
      output({
        address: this.scripts.feeAddress,
        value: { lovelace: paidFee },
        datum: { type: "inline", data: payoutData(state.receiptName, "fee") },
        label: "fee",
      }),
      validity({ from: now, until: Math.min(state.deadline - 1, now + 180_000) }),
      guard.pubKey({ keyHash: paymentKeyHash(creatorAddress) }),
    ]);
  };

  refundPool = async (
    pool: UTxO,
    brandAddress: string,
    options?: { validFrom?: number },
  ): Promise<BuiltTx> => {
    const raw = pool.output.plutusData;
    if (!raw) throw new Error("Pool UTxO has no datum.");
    const state = parseCampaignDatum(raw);
    if (!state || state.kind !== "pool") throw new Error("That UTxO is not a campaign pool.");
    const nftUnit = this.scripts.identityPolicyId + state.nftName;
    const from = options?.validFrom ?? state.deadline + 1;
    return this.withSettings([
      spend.plutus({
        utxo: pool,
        script: { code: this.scripts.campaignScript, version: LANGUAGE_VERSION },
        redeemer: { data: (tx) => mConStr3([tx.output("refund")]) },
        label: "pool",
      }),
      mint.plutus({
        script: { code: this.scripts.identityScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr3([]) },
        assets: { [state.nftName]: -1n },
        label: "burn",
      }),
      output({
        address: brandAddress,
        value: { lovelace: lovelaceOf(pool) },
        datum: { type: "inline", data: payoutData(state.nftName, "refund") },
        label: "refund",
      }),
      validity({ from, until: from + 180_000 }),
      guard.pubKey({ keyHash: paymentKeyHash(brandAddress) }),
    ]);
  };

  refundAllocation = async (
    allocation: UTxO,
    brandAddress: string,
    options?: { validFrom?: number },
  ): Promise<BuiltTx> => {
    const state = this.readAllocation(allocation);
    const from = options?.validFrom ?? state.deadline + 1;
    return this.withSettings([
      spend.plutus({
        utxo: allocation,
        script: { code: this.scripts.campaignScript, version: LANGUAGE_VERSION },
        redeemer: { data: (tx) => mConStr4([tx.output("refund")]) },
        label: "allocation",
      }),
      mint.plutus({
        script: { code: this.scripts.identityScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr2Empty() },
        assets: { [state.receiptName]: -1n },
        label: "burn",
      }),
      output({
        address: brandAddress,
        value: { lovelace: state.amount },
        datum: { type: "inline", data: payoutData(state.receiptName, "refund") },
        label: "refund",
      }),
      validity({ from, until: from + 180_000 }),
      guard.pubKey({ keyHash: paymentKeyHash(brandAddress) }),
    ]);
  };

  private readAllocation(utxo: UTxO): AllocationState {
    const raw = utxo.output.plutusData;
    if (!raw) throw new Error("Allocation UTxO has no datum.");
    const state = parseCampaignDatum(raw);
    if (!state || state.kind !== "allocation") {
      throw new Error("That UTxO is not a creator allocation.");
    }
    state.lovelace = lovelaceOf(utxo);
    return state;
  }
}

function mConStr2(fields: Data[]): Data {
  return { alternative: 2, fields };
}

function mConStr3(fields: Data[]): Data {
  return { alternative: 3, fields };
}

function mConStr4(fields: Data[]): Data {
  return { alternative: 4, fields };
}
