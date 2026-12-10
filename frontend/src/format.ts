import { splitFee } from "campaign-vault-off-chain";

export type CampaignStatus = "active" | "expired" | "fully claimed";

const DUST = 5_000_000n;

export function formatAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const value = lovelace < 0n ? -lovelace : lovelace;
  const whole = value / 1_000_000n;
  const frac = (value % 1_000_000n).toString().padStart(6, "0").slice(0, 2);
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${grouped}.${frac} ADA`;
}

export function formatWhen(ms: number): string {
  if (!Number.isFinite(ms)) return "Unknown deadline";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms));
}

export function countdown(deadline: number, now: number): string {
  const left = deadline - now;
  if (left <= 0) return "Deadline passed";
  const total = Math.floor(left / 1000);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

export function campaignStatus(
  deadline: number,
  poolLovelace: bigint,
  openAllocations: number,
  now: number,
): CampaignStatus {
  if (now >= deadline) return "expired";
  if (poolLovelace <= DUST && openAllocations === 0) return "fully claimed";
  return "active";
}

export function feeBreakdown(amount: bigint, feeBps: number): { fee: bigint; net: bigint } | null {
  try {
    return splitFee(amount, feeBps);
  } catch {
    return null;
  }
}

export function cardanoscanTx(hash: string): string {
  return `https://preprod.cardanoscan.io/transaction/${hash}`;
}

export function cardanoscanAddress(address: string): string {
  return `https://preprod.cardanoscan.io/address/${address}`;
}

export function shortHash(value: string, head = 8, tail = 6): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

export function humanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const text = raw.replace(/\s+/g, " ").trim();
  const lower = text.toLowerCase();
  if (
    lower.includes("user declined") ||
    lower.includes("user rejected") ||
    lower.includes("cancelled") ||
    lower.includes("canceled")
  ) {
    return "The wallet cancelled the transaction.";
  }
  if (lower.includes("no utxos") || lower.includes("no utxo")) {
    return "This wallet has no ADA to pay the transaction fee.";
  }
  if (lower.includes("too small") || lower.includes("at least")) {
    return text;
  }
  if (lower.includes("not approved") || lower.includes("has not signed")) {
    return "The approver has not released this allocation yet.";
  }
  if (lower.includes("deadline")) return text;
  if (lower.includes("fetch") || lower.includes("network") || lower.includes("failed to")) {
    return "The preprod provider did not answer. Check the network and try again.";
  }
  if (text.length > 220) return `${text.slice(0, 220)}…`;
  return text || "Something went wrong. Try again.";
}
