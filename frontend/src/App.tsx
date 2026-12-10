import { useEffect, useMemo, useState } from "react";
import {
  BlockfrostProvider,
  BrowserWallet,
  KoiosProvider,
  type Wallet,
} from "@meshsdk/core";
import {
  CampaignVault,
  credentialOfAddress,
  minimumReward,
  type CampaignUtxo,
  type SettingsRef,
} from "campaign-vault-off-chain";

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

const env = import.meta.env;

function adaToLovelace(ada: string): bigint {
  const value = Number(ada);
  if (!Number.isFinite(value) || value <= 0) throw new Error("Enter an ADA amount.");
  return BigInt(Math.round(value * 1_000_000));
}

async function loadProtocol(): Promise<Protocol> {
  let file: ProtocolFile = {};
  try {
    const response = await fetch("/protocol.json");
    if (response.ok) file = (await response.json()) as ProtocolFile;
  } catch {
    file = {};
  }
  const settings: SettingsRef = {
    policyId: env.VITE_SETTINGS_POLICY_ID || file.settingsPolicyId || "",
    tokenName: env.VITE_SETTINGS_TOKEN_NAME || file.settingsTokenName || "73657474696e6773",
    address: env.VITE_SETTINGS_ADDRESS || file.settingsAddress || "",
  };
  return {
    settings,
    feeAddress: env.VITE_FEE_ADDRESS || file.feeAddress || "",
    feeBps: Number(env.VITE_FEE_BPS || file.feeBps || 150),
    campaignAddress: file.campaignAddress || "",
    identityPolicyId: file.identityPolicyId || "",
  };
}

function providerFromEnv() {
  if ((env.VITE_PROVIDER ?? "blockfrost") === "koios") {
    const token = env.VITE_KOIOS_TOKEN ?? "";
    if (!token) throw new Error("Set VITE_KOIOS_TOKEN in frontend/.env.");
    return new KoiosProvider("preprod", token);
  }
  const projectId = env.VITE_BLOCKFROST_PROJECT_ID ?? "";
  if (!projectId) throw new Error("Set VITE_BLOCKFROST_PROJECT_ID in frontend/.env.");
  return new BlockfrostProvider(projectId);
}

export function App() {
  const [protocol, setProtocol] = useState<Protocol | null>(null);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [wallet, setWallet] = useState<BrowserWallet | null>(null);
  const [address, setAddress] = useState("");
  const [role, setRole] = useState<"brand" | "creator">("brand");
  const [rows, setRows] = useState<CampaignUtxo[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("250");
  const [creatorAmount, setCreatorAmount] = useState("200");
  const [creatorAddress, setCreatorAddress] = useState("");
  const [approver, setApprover] = useState("");
  const [deadline, setDeadline] = useState("");

  useEffect(() => {
    loadProtocol().then(setProtocol).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    });
    BrowserWallet.getAvailableWallets()
      .then(setWallets)
      .catch(() => setWallets([]));
  }, []);

  const missingKey = (env.VITE_PROVIDER ?? "blockfrost") === "koios"
    ? !(env.VITE_KOIOS_TOKEN ?? "")
    : !(env.VITE_BLOCKFROST_PROJECT_ID ?? "");

  const vault = useMemo(() => {
    if (missingKey || !wallet || !protocol?.settings.policyId || !protocol.feeAddress) return null;
    return new CampaignVault({
      provider: providerFromEnv(),
      network: "preprod",
      wallet,
      settings: protocol.settings,
      feeAddress: protocol.feeAddress,
      feeBps: protocol.feeBps,
      networkId: 0,
    });
  }, [wallet, protocol, missingKey]);

  async function connect(name: string) {
    setError("");
    const enabled = await BrowserWallet.enable(name);
    setWallet(enabled);
    const change = await enabled.getChangeAddress();
    setAddress(change);
    setApprover((current) => current || change);
  }

  async function refresh() {
    if (!vault) return;
    setRows(await vault.list());
  }

  useEffect(() => {
    if (!vault) return;
    vault.list().then(setRows).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : String(err));
    });
  }, [vault]);

  async function run(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const configured = Boolean(protocol?.settings.policyId && protocol.feeAddress);
  const floorAda = protocol ? Number(minimumReward(protocol.feeBps)) / 1_000_000 : 0;

  return (
    <main className="shell">
      <header>
        <div>
          <span className="mark">preprod</span>
          <h1>CampaignVault</h1>
          <p className="lede">
            A brand locks ADA for a creator campaign. An approver releases each
            milestone, the creator claims, and a {((protocol?.feeBps ?? 150) / 100).toFixed(2)}% protocol
            fee is paid on the claim. After the deadline the unclaimed balance returns to the brand.
          </p>
        </div>
      </header>

      {missingKey && (
        <section className="panel">
          <h2>Provider key</h2>
          <p>
            Add a preprod Blockfrost project id or a Koios token to <span className="mono">frontend/.env</span>.
            See <span className="mono">frontend/.env.example</span>.
          </p>
        </section>
      )}

      {!configured && (
        <section className="panel">
          <h2>Protocol not published yet</h2>
          <p>
            Copy <span className="mono">frontend/.env.example</span> to{" "}
            <span className="mono">frontend/.env</span> and set a preprod Blockfrost or Koios key.
            Campaign parameters are filled by <span className="mono">just deploy-preprod</span> into{" "}
            <span className="mono">frontend/public/protocol.json</span>, or by the{" "}
            <span className="mono">VITE_SETTINGS_*</span> and <span className="mono">VITE_FEE_ADDRESS</span> variables.
          </p>
        </section>
      )}

      {configured && (
        <section className="panel">
          <p className="mono">Campaign {protocol?.campaignAddress || vault?.scripts.campaignAddress}</p>
          <p className="mono">Policy {protocol?.identityPolicyId || vault?.scripts.identityPolicyId}</p>
          <p className="mono">Fee {protocol?.feeAddress}</p>
        </section>
      )}

      <section className="panel">
        <h2>Wallet</h2>
        {address ? (
          <p className="mono">{address}</p>
        ) : (
          <div className="wallets">
            {wallets.length === 0 && <p>No CIP-30 wallet detected. Install a preprod wallet such as Eternl, Lace, or Flint.</p>}
            {wallets.map((item) => (
              <button key={item.name} type="button" onClick={() => connect(item.name)}>
                {item.icon && <img src={item.icon} alt="" />}
                {item.name}
              </button>
            ))}
          </div>
        )}
      </section>

      {error && <p className="error" role="alert">{error}</p>}

      <div className="tabs" role="tablist">
        <button type="button" role="tab" aria-selected={role === "brand"} onClick={() => setRole("brand")}>Brand</button>
        <button type="button" role="tab" aria-selected={role === "creator"} onClick={() => setRole("creator")}>Creator</button>
      </div>

      {role === "brand" && (
        <section className="panel" role="tabpanel">
          <h2>Lock a campaign</h2>
          <form
            className="row"
            onSubmit={(event) => {
              event.preventDefault();
              if (!vault) return;
              void run(async () => {
                const when = new Date(deadline).getTime();
                if (!Number.isFinite(when)) throw new Error("Choose a deadline.");
                const built = await vault.createCampaign({
                  deadline: when,
                  approverAddress: approver || address,
                  lovelace: adaToLovelace(amount),
                  brandAddress: address,
                });
                await built.sign();
                await built.submit();
              });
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
              <input value={approver} onChange={(event) => setApprover(event.target.value)} required />
            </label>
            <button type="submit" disabled={busy || !vault}>Lock funds</button>
          </form>
          <p>At {protocol?.feeBps ?? 150} basis points, lock at least {floorAda.toFixed(2)} ADA.</p>

          <h2>Campaigns</h2>
          <button className="ghost" type="button" disabled={!vault || busy} onClick={() => run(refresh)}>Refresh</button>
          {rows.filter((row) => row.state.kind === "pool").map((row) => (
            <article className="card" key={`${row.input.txHash}#${row.input.outputIndex}`}>
              <strong>{Number(row.state.lovelace) / 1_000_000} ADA in the pool</strong>
              <span className="mono">deadline {new Date(row.state.kind === "pool" ? row.state.deadline : 0).toISOString()}</span>
              <form
                className="row"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!vault) return;
                  void run(async () => {
                    const built = await vault.addCreator(row, {
                      creatorAddress,
                      lovelace: adaToLovelace(creatorAmount),
                      brandAddress: address,
                    });
                    await built.sign();
                    await built.submit();
                  });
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
                <button type="submit" disabled={busy || !vault}>Add creator</button>
              </form>
              <button
                className="ghost"
                type="button"
                disabled={busy || !vault}
                onClick={() => run(async () => {
                  if (!vault) return;
                  const built = await vault.refundPool(row, address);
                  await built.sign();
                  await built.submit();
                })}
              >
                Refund after deadline
              </button>
            </article>
          ))}
          {rows.filter((row) => row.state.kind === "allocation").map((row) => (
            <article className="card" key={`${row.input.txHash}#${row.input.outputIndex}`}>
              <strong>
                Allocation {Number(row.state.kind === "allocation" ? row.state.amount : 0n) / 1_000_000} ADA
                {row.state.kind === "allocation" && row.state.approved ? " · approved" : " · waiting"}
              </strong>
              <span className="mono">
                creator {row.state.kind === "allocation" ? row.state.creator.hash : ""}
              </span>
              {row.state.kind === "allocation" && !row.state.approved && (
                <button
                  type="button"
                  disabled={busy || !vault}
                  onClick={() => run(async () => {
                    if (!vault) return;
                    const built = await vault.approve(row, address);
                    await built.sign();
                    await built.submit();
                  })}
                >
                  Approve
                </button>
              )}
            </article>
          ))}
        </section>
      )}

      {role === "creator" && (
        <section className="panel" role="tabpanel">
          <h2>Your allocations</h2>
          <button className="ghost" type="button" disabled={!vault || busy} onClick={() => run(refresh)}>Refresh</button>
          {rows.filter((row) => row.state.kind === "allocation").map((row) => {
            const mine = row.state.kind === "allocation" && address !== "" && credentialOfAddress(address).hash === row.state.creator.hash;
            return (
              <article className="card" key={`${row.input.txHash}#${row.input.outputIndex}`}>
                <strong>{Number(row.state.kind === "allocation" ? row.state.amount : 0n) / 1_000_000} ADA</strong>
                <span>{row.state.kind === "allocation" && row.state.approved ? "Approved" : "Not approved yet"}</span>
                {mine && row.state.kind === "allocation" && row.state.approved && (
                  <button
                    type="button"
                    disabled={busy || !vault}
                    onClick={() => run(async () => {
                      if (!vault) return;
                      const built = await vault.claim(row, address);
                      await built.sign();
                      await built.submit();
                    })}
                  >
                    Claim
                  </button>
                )}
              </article>
            );
          })}
        </section>
      )}
    </main>
  );
}
