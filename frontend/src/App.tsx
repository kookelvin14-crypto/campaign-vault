import { useEffect, useMemo, useState } from "react";
import {
  BlockfrostProvider,
  BrowserWallet,
  KoiosProvider,
  type UTxO,
  type Wallet,
} from "@meshsdk/core";
import {
  CampaignVault,
  credentialOfAddress,
  minimumReward,
  parseCampaignDatum,
  type AllocationState,
  type CampaignUtxo,
  type PoolState,
  type SettingsRef,
} from "campaign-vault-off-chain";
import {
  campaignStatus,
  cardanoscanAddress,
  cardanoscanTx,
  countdown,
  feeBreakdown,
  formatAda,
  formatWhen,
  humanError,
  shortHash,
  type CampaignStatus,
} from "./format";

type ProtocolFile = {
  campaignAddress?: string;
  identityPolicyId?: string;
  feeAddress?: string;
  feeBps?: number;
  settingsPolicyId?: string;
  settingsTokenName?: string;
  settingsAddress?: string;
};

type Protocol = {
  settings: SettingsRef;
  feeAddress: string;
  feeBps: number;
  campaignAddress: string;
  identityPolicyId: string;
};

type Role = "browse" | "brand" | "creator";

type Toast = { title: string; txHash: string };

const env = import.meta.env;

function adaToLovelace(ada: string): bigint {
  const value = Number(ada);
  if (!Number.isFinite(value) || value <= 0) throw new Error("Enter an ADA amount greater than zero.");
  return BigInt(Math.round(value * 1_000_000));
}

function readProvider() {
  const blockfrost = (env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();
  const koios = (env.VITE_KOIOS_TOKEN ?? "").trim();
  const prefer = (env.VITE_PROVIDER ?? "").trim();
  if (prefer === "blockfrost" || (prefer !== "koios" && blockfrost)) {
    if (!blockfrost) {
      throw new Error("Add a preprod Blockfrost project id before building the site.");
    }
    return new BlockfrostProvider(blockfrost);
  }
  // VITE_KOIOS_URL overrides the base. Dev uses the Vite /koios proxy.
  // A production build calls public Koios directly; a /koios rewrite is optional.
  const configured = (env.VITE_KOIOS_URL ?? "").trim();
  const base = configured
    ? (configured.endsWith("/") ? configured : `${configured}/`)
    : import.meta.env.DEV
      ? `${window.location.origin}/koios/`
      : "https://preprod.koios.rest/api/v1/";
  const provider = new KoiosProvider(base as "preprod", koios);
  if (!koios) {
    const client = provider as unknown as { _axiosInstance?: { defaults: { headers: Record<string, unknown> } } };
    const headers = client._axiosInstance?.defaults.headers;
    if (headers) {
      delete headers.Authorization;
      const common = headers.common as Record<string, unknown> | undefined;
      if (common) delete common.Authorization;
    }
  }
  return provider;
}

async function loadProtocol(): Promise<Protocol> {
  let file: ProtocolFile = {};
  try {
    const response = await fetch("/protocol.json");
    if (response.ok) file = (await response.json()) as ProtocolFile;
  } catch {
    file = {};
  }
  return {
    settings: {
      policyId: env.VITE_SETTINGS_POLICY_ID || file.settingsPolicyId || "",
      tokenName: env.VITE_SETTINGS_TOKEN_NAME || file.settingsTokenName || "73657474696e6773",
      address: env.VITE_SETTINGS_ADDRESS || file.settingsAddress || "",
    },
    feeAddress: env.VITE_FEE_ADDRESS || file.feeAddress || "",
    feeBps: Number(env.VITE_FEE_BPS || file.feeBps || 150),
    campaignAddress: file.campaignAddress || "",
    identityPolicyId: file.identityPolicyId || "",
  };
}

function lovelaceOf(utxo: UTxO): bigint {
  const hit = utxo.output.amount.find((asset) => asset.unit === "lovelace");
  return BigInt(hit?.quantity ?? "0");
}

async function loadCampaigns(address: string): Promise<CampaignUtxo[]> {
  const utxos = await readProvider().fetchAddressUTxOs(address);
  const rows: CampaignUtxo[] = [];
  for (const utxo of utxos) {
    const raw = utxo.output.plutusData;
    if (!raw) continue;
    try {
      const state = parseCampaignDatum(raw);
      if (!state) continue;
      state.lovelace = lovelaceOf(utxo);
      rows.push(Object.assign(utxo, { state }));
    } catch {
      // Reference-script outputs and unrelated datums are not campaigns.
    }
  }
  return rows;
}

function isPool(row: CampaignUtxo): row is CampaignUtxo & { state: PoolState } {
  return row.state.kind === "pool";
}

function isAllocation(row: CampaignUtxo): row is CampaignUtxo & { state: AllocationState } {
  return row.state.kind === "allocation";
}

function statusClass(status: CampaignStatus | "waiting" | "approved"): string {
  if (status === "expired") return "status expired";
  if (status === "fully claimed") return "status claimed";
  if (status === "waiting") return "status waiting";
  return "status";
}

function FeeBox({ amount, feeBps }: { amount: bigint; feeBps: number }) {
  const split = feeBreakdown(amount, feeBps);
  if (!split) return <p className="muted">That amount is below the minimum for this fee.</p>;
  const pct = (feeBps / 100).toFixed(2);
  return (
    <div className="breakdown">
      <span>Reward</span>
      <strong>{formatAda(amount)}</strong>
      <span>Protocol fee ({pct}%)</span>
      <strong>{formatAda(split.fee)}</strong>
      <span>Creator receives</span>
      <strong>{formatAda(split.net)}</strong>
    </div>
  );
}

export function App() {
  const [protocol, setProtocol] = useState<Protocol | null>(null);
  const [rows, setRows] = useState<CampaignUtxo[]>([]);
  const [loading, setLoading] = useState(true);
  const [role, setRole] = useState<Role>("browse");
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [toast, setToast] = useState<Toast | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [amount, setAmount] = useState("250");
  const [creatorAmount, setCreatorAmount] = useState("200");
  const [creatorAddress, setCreatorAddress] = useState("");
  const [approver, setApprover] = useState("");
  const [deadline, setDeadline] = useState("");

  useEffect(() => {
    loadProtocol()
      .then(setProtocol)
      .catch((err: unknown) => setError(humanError(err)));
    BrowserWallet.getAvailableWallets().then(setWallets).catch(() => setWallets([]));
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!protocol?.campaignAddress) {
      setLoading(false);
      return;
    }
    setLoading(true);
    loadCampaigns(protocol.campaignAddress)
      .then(setRows)
      .catch((err: unknown) => setError(humanError(err)))
      .finally(() => setLoading(false));
  }, [protocol]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 12000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const vault = useMemo(() => {
    if (!wallet || !protocol?.settings.policyId || !protocol.feeAddress) return null;
    return new CampaignVault({
      provider: readProvider(),
      network: "preprod",
      wallet,
      settings: protocol.settings,
      feeAddress: protocol.feeAddress,
      feeBps: protocol.feeBps,
      networkId: 0,
    });
  }, [wallet, protocol]);

  const feeBps = protocol?.feeBps ?? 150;
  const pools = rows.filter(isPool);
  const allocations = rows.filter(isAllocation);
  const myHash = address ? credentialOfAddress(address).hash : "";

  async function refresh() {
    if (!protocol?.campaignAddress) return;
    setRows(await loadCampaigns(protocol.campaignAddress));
  }

  async function connect(name: string) {
    setError("");
    setBusy("Connecting wallet…");
    try {
      const enabled = await BrowserWallet.enable(name);
      const change = await enabled.getChangeAddress();
      setWallet(enabled);
      setAddress(change);
      setApprover((current) => current || change);
    } catch (err) {
      setError(humanError(err));
    } finally {
      setBusy("");
    }
  }

  async function run(label: string, action: () => Promise<string>, title: string) {
    if (!vault) {
      setError("Connect a preprod wallet to submit this transaction.");
      setRole("brand");
      return;
    }
    setError("");
    setBusy(label);
    try {
      const txHash = await action();
      setToast({ title, txHash });
      await refresh();
    } catch (err) {
      setError(humanError(err));
    } finally {
      setBusy("");
    }
  }

  const previewLovelace = (() => {
    try {
      return adaToLovelace(creatorAmount);
    } catch {
      return null;
    }
  })();

  return (
    <div className="app">
      <header className="top">
        <div className="top-inner">
          <div className="top-row">
            <div className="brand-lockup">
              <h1>CampaignVault</h1>
              <span className="badge">Preprod</span>
            </div>
            <div className="wallet-box">
              {address ? (
                <>
                  <span className="mono">{shortHash(address, 14, 8)}</span>
                  <button type="button" onClick={() => { setWallet(null); setAddress(""); }}>Disconnect</button>
                </>
              ) : (
                <div className="wallets">
                  {wallets.length === 0 && <span>No browser wallet found</span>}
                  {wallets.map((item) => (
                    <button key={item.name} type="button" onClick={() => connect(item.name)} disabled={Boolean(busy)}>
                      {item.icon && <img src={item.icon} alt="" />}
                      {item.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          <p className="tagline">
            Brands lock a campaign budget. Creators claim it after approval. Unclaimed ADA returns when the deadline passes.
          </p>
        </div>
      </header>

      <main className="shell">
        <div className="tabs" role="tablist">
          {(["browse", "brand", "creator"] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={role === item}
              onClick={() => setRole(item)}
            >
              {item === "browse" ? "Browse campaigns" : item === "brand" ? "Brand" : "Creator"}
            </button>
          ))}
        </div>

        {busy && <p className="banner info" role="status">{busy}</p>}
        {error && <p className="banner error" role="alert">{error}</p>}

        {role === "browse" && (
          <section role="tabpanel">
            <section className="panel">
              <h2>Live campaigns</h2>
              <p className="muted">
                Read from the campaign address. A wallet is only needed to lock, approve, or claim.
              </p>
              {protocol?.campaignAddress && (
                <p className="mono">
                  <a href={cardanoscanAddress(protocol.campaignAddress)}>{protocol.campaignAddress}</a>
                </p>
              )}
              <button className="ghost" type="button" onClick={() => refresh().catch((err: unknown) => setError(humanError(err)))} disabled={loading}>
                {loading ? "Loading…" : "Refresh"}
              </button>
            </section>
            {loading && <p className="panel">Loading campaigns from preprod…</p>}
            {!loading && pools.length === 0 && (
              <p className="panel empty">No campaign pools are locked at this address right now.</p>
            )}
            <div className="grid">
              {pools.map((pool) => {
                const open = allocations.filter((row) => row.state.nftName === pool.state.nftName);
                const status = campaignStatus(pool.state.deadline, pool.state.lovelace, open.length, now);
                return (
                  <article className="card" key={`${pool.input.txHash}#${pool.input.outputIndex}`}>
                    <div className="card-head">
                      <strong>{formatAda(pool.state.lovelace)} still in the pool</strong>
                      <span className={statusClass(status)}>{status}</span>
                    </div>
                    <div className="meta">
                      <span>{countdown(pool.state.deadline, now)}</span>
                      <span className="muted">{formatWhen(pool.state.deadline)}</span>
                    </div>
                    <p className="mono">
                      <a href={cardanoscanTx(pool.input.txHash)}>{shortHash(pool.input.txHash)}</a>
                      {" · "}nft {shortHash(pool.state.nftName)}
                    </p>
                    {open.length === 0 && <p className="muted">No open creator allocations.</p>}
                    {open.map((row) => (
                      <p key={`${row.input.txHash}#${row.input.outputIndex}`}>
                        {formatAda(row.state.amount)} · {row.state.approved ? "approved" : "waiting for approval"} · creator {shortHash(row.state.creator.hash)}
                      </p>
                    ))}
                  </article>
                );
              })}
            </div>
          </section>
        )}

        {role === "brand" && (
          <section role="tabpanel" className="grid two">
            <section className="panel">
              <h2>Lock a campaign</h2>
              <p className="muted">The approver can be your own address. Minimum lock is {formatAda(minimumReward(feeBps))} so the fee output can exist.</p>
              <form
                className="row"
                onSubmit={(event) => {
                  event.preventDefault();
                  const when = new Date(deadline).getTime();
                  void run("Waiting for your wallet…", async () => {
                    if (!vault) throw new Error("Connect a preprod wallet to lock funds.");
                    if (!Number.isFinite(when)) throw new Error("Choose a deadline.");
                    if (when <= Date.now()) throw new Error("The deadline has to be in the future.");
                    const built = await vault.createCampaign({
                      deadline: when,
                      approverAddress: approver || address,
                      lovelace: adaToLovelace(amount),
                      brandAddress: address,
                    });
                    setBusy("Submitting the lock transaction…");
                    await built.sign();
                    await built.submit();
                    return built.txHash;
                  }, "Campaign locked");
                }}
              >
                <label>
                  Reward (ADA)
                  <input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" />
                </label>
                <label>
                  Deadline
                  <input type="datetime-local" value={deadline} onChange={(event) => setDeadline(event.target.value)} required />
                </label>
                <label>
                  Approver address
                  <input value={approver} onChange={(event) => setApprover(event.target.value)} placeholder="Defaults to your wallet" />
                </label>
                <button className="primary" type="submit" disabled={Boolean(busy)}>{busy ? "Working…" : "Lock funds"}</button>
              </form>
            </section>
            <section className="panel">
              <h2>Your pools</h2>
              {pools.length === 0 && <p className="muted">Pools you lock show up here.</p>}
              {pools.map((pool) => {
                const expired = now >= pool.state.deadline;
                return (
                  <article className="card" key={`${pool.input.txHash}#${pool.input.outputIndex}`}>
                    <div className="card-head">
                      <strong>{formatAda(pool.state.lovelace)}</strong>
                      <span className={statusClass(expired ? "expired" : "active")}>{expired ? "expired" : "active"}</span>
                    </div>
                    <p>{countdown(pool.state.deadline, now)} · {formatWhen(pool.state.deadline)}</p>
                    <form
                      className="row"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void run("Waiting for your wallet…", async () => {
                          if (!vault) throw new Error("Connect a preprod wallet to add a creator.");
                          const built = await vault.addCreator(pool, {
                            creatorAddress,
                            lovelace: adaToLovelace(creatorAmount),
                            brandAddress: address,
                          });
                          setBusy("Submitting the allocation…");
                          await built.sign();
                          await built.submit();
                          return built.txHash;
                        }, "Creator added");
                      }}
                    >
                      <label>
                        Creator address
                        <input value={creatorAddress} onChange={(event) => setCreatorAddress(event.target.value)} required />
                      </label>
                      <label>
                        Allocation (ADA)
                        <input value={creatorAmount} onChange={(event) => setCreatorAmount(event.target.value)} />
                      </label>
                      <button type="submit" disabled={Boolean(busy) || expired}>{expired ? "Deadline passed" : "Add creator"}</button>
                    </form>
                    {previewLovelace !== null && <FeeBox amount={previewLovelace} feeBps={feeBps} />}
                    <button
                      className="ghost"
                      type="button"
                      disabled={Boolean(busy) || !expired}
                      onClick={() => run("Waiting for your wallet…", async () => {
                        if (!vault) throw new Error("Connect a preprod wallet to refund.");
                        const built = await vault.refundPool(pool, address);
                        setBusy("Submitting the refund…");
                        await built.sign();
                        await built.submit();
                        return built.txHash;
                      }, "Pool refunded")}
                    >
                      {expired ? "Refund remaining ADA" : "Refund opens after the deadline"}
                    </button>
                  </article>
                );
              })}
            </section>
          </section>
        )}

        {role === "creator" && (
          <section role="tabpanel" className="panel">
            <h2>Allocations</h2>
            <p className="muted">A claim pays the protocol fee before the rest reaches you. Connect the creator wallet to sign.</p>
            {allocations.length === 0 && <p>No creator allocations are waiting at the script.</p>}
            <div className="grid">
              {allocations.map((row) => {
                const mine = myHash !== "" && myHash === row.state.creator.hash;
                const expired = now >= row.state.deadline;
                return (
                  <article className="card" key={`${row.input.txHash}#${row.input.outputIndex}`}>
                    <div className="card-head">
                      <strong>{formatAda(row.state.amount)}</strong>
                      <span className={statusClass(row.state.approved ? "approved" : "waiting")}>
                        {row.state.approved ? "approved" : "waiting"}
                      </span>
                    </div>
                    <p>{countdown(row.state.deadline, now)} · creator {shortHash(row.state.creator.hash)}</p>
                    <FeeBox amount={row.state.amount} feeBps={feeBps} />
                    <button
                      className="primary"
                      type="button"
                      disabled={Boolean(busy) || !mine || !row.state.approved || expired}
                      onClick={() => run("Waiting for your wallet…", async () => {
                        if (!vault) throw new Error("Connect the creator wallet to claim.");
                        const built = await vault.claim(row, address);
                        setBusy("Submitting the claim…");
                        await built.sign();
                        await built.submit();
                        return built.txHash;
                      }, "Reward claimed")}
                    >
                      {expired ? "Deadline passed" : !row.state.approved ? "Waiting for approval" : mine ? "Claim" : "Connect the creator wallet"}
                    </button>
                  </article>
                );
              })}
            </div>
          </section>
        )}
      </main>

      <footer className="shell footer">
        <a href="https://x.com/ledumkelvin">Frederick Koo (@ledumkelvin), Founder & Builder</a>
      </footer>

      {toast && (
        <aside className="toast" role="status">
          <strong>{toast.title}</strong>
          <div className="toast-actions">
            <a href={cardanoscanTx(toast.txHash)}>View on Cardanoscan</a>
            <button type="button" onClick={() => setToast(null)}>Dismiss</button>
          </div>
        </aside>
      )}
    </div>
  );
}
